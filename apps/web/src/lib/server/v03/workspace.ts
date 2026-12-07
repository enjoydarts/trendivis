import type {
	FeatureSnapshot,
	Instrument,
	Market,
	PriceBasis,
	SignalEvent
} from '@trendivis/contracts';
import {
	analyzeV03Market,
	previewV03Notifications,
	V03_ANALYSIS_CONFIG,
	type V03MarketAnalysis,
	type V03NotificationPreview,
	type V03RankedCandidate
} from '@trendivis/core';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import {
	ANALYSIS_PREFIX,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './artifacts.ts';
import { AnalysisBatchStore, type AnalysisRun } from './batch.ts';
import {
	loadAnalysisFixture,
	normaliseFixtureHistory,
	OFFLINE_FEATURE_VERSION,
	type AnalysisFixtureInput
} from './fixture.ts';
import { utcInstant } from './private-research-report.ts';
import { FixtureResearchStore } from './research.ts';

export interface PartitionReference {
	key: string;
	sha256: string;
	month: string;
	rows: number;
}

export interface AnalysisPublication {
	analysis: V03MarketAnalysis;
	instruments: Instrument[];
	historyKey: string;
	partitions: PartitionReference[];
	pagination: AnalysisFixtureInput['pagination'];
	notificationPreviews?: V03NotificationPreview[];
}

export class AnalysisRequestError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new AnalysisRequestError(400, 'invalid_request', 'Expected a JSON object');
	}
	return value as Record<string, unknown>;
}

export function textField(value: unknown, field: string, maximum = 250): string {
	if (typeof value !== 'string' || !value || value.length > maximum) {
		throw new AnalysisRequestError(400, 'invalid_request', `Invalid ${field}`);
	}
	return value;
}

export function marketOf(value: unknown): Market {
	if (value === 'JP' || value === 'US') return value;
	throw new AnalysisRequestError(400, 'invalid_market', 'Choose JP or US');
}

export function dateField(value: unknown): string {
	const day = textField(value, 'date', 10);
	if (
		!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
		!Number.isFinite(Date.parse(day)) ||
		new Date(day).toISOString().slice(0, 10) !== day
	) {
		throw new AnalysisRequestError(400, 'invalid_date', 'Use an ISO calendar date');
	}
	return day;
}

export async function readBody(request: Request, limit = 8192): Promise<Record<string, unknown>> {
	if (!request.body || !request.headers.get('content-type')?.startsWith('application/json')) {
		throw new AnalysisRequestError(415, 'unsupported_content_type', 'Expected application/json');
	}
	const reader = request.body.getReader();
	let used = 0;
	const decoder = new TextDecoder();
	let body = '';
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			used += value.byteLength;
			if (used > limit) {
				await reader.cancel();
				throw new AnalysisRequestError(
					413,
					'request_too_large',
					'Analysis request exceeds its size limit'
				);
			}
			body += decoder.decode(value, { stream: true });
		}
		body += decoder.decode();
	} finally {
		reader.releaseLock();
	}
	try {
		return record(JSON.parse(body));
	} catch (error) {
		if (error instanceof AnalysisRequestError) throw error;
		throw new AnalysisRequestError(400, 'invalid_json', 'Malformed JSON');
	}
}

export type FeatureHistory = Record<string, FeatureSnapshot[]>;

// Wire fields for features-v03-local-v1 from engine/indicators.py.
const OFFLINE_FEATURE_COLUMNS = [
	'sma_5',
	'sma_20',
	'sma_25',
	'sma_50',
	'sma_75',
	'sma_200',
	'ema_12',
	'ema_26',
	'ema_50',
	'rsi_14',
	'macd_line',
	'macd_signal',
	'macd_hist',
	'adx_14',
	'di_plus_14',
	'di_minus_14',
	'supertrend',
	'stoch_k',
	'stoch_d',
	'bb_upper',
	'bb_mid',
	'bb_lower',
	'bb_width',
	'atr_14',
	'atr_pct',
	'obv',
	'mfi_14',
	'rvol_20',
	'donchian_high_20',
	'donchian_low_20',
	'donchian_high_55',
	'donchian_low_55',
	'high_252',
	'low_252',
	'roc_5',
	'roc_20',
	'roc_60',
	'return_20_pct',
	'return_60_pct',
	'relative_strength_20',
	'relative_strength_60',
	'max_drawdown_60',
	'max_drawdown_252'
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function hasFeatureRegistry(value: unknown): value is Record<string, unknown> {
	return (
		isPlainRecord(value) &&
		Object.keys(value).length === OFFLINE_FEATURE_COLUMNS.length &&
		OFFLINE_FEATURE_COLUMNS.every((key) => Object.hasOwn(value, key))
	);
}

function validFeatureMaps(snapshot: Partial<FeatureSnapshot>) {
	const { features, validity, unavailable_reasons: reasons } = snapshot;
	if (!hasFeatureRegistry(features) || !hasFeatureRegistry(validity) || !isPlainRecord(reasons)) {
		return false;
	}
	let unavailable = 0;
	for (const key of OFFLINE_FEATURE_COLUMNS) {
		const value = features[key];
		if (validity[key] !== (value !== null) || (value !== null && !Number.isFinite(value))) {
			return false;
		}
		if (value === null) {
			const reason = reasons[key];
			if (!Object.hasOwn(reasons, key) || typeof reason !== 'string' || !reason.trim())
				return false;
			unavailable++;
		}
	}
	return Object.keys(reasons).length === unavailable;
}

export function replayFixtureEvents(fixture: AnalysisFixtureInput, features: FeatureHistory) {
	const instruments = fixture.histories.map((history) => ({
		instrument_id: history.instrument.id,
		bars: normaliseFixtureHistory(history),
		snapshots: features[history.instrument.id] ?? []
	}));
	const sessions = fixture.calendar.map(({ date }) => date);
	const events: SignalEvent[] = [];
	for (const { date, closesAt } of fixture.calendar.slice(V03_ANALYSIS_CONFIG.warmup_bars - 1)) {
		if (date > fixture.session) break;
		const scan = analyzeV03Market({
			market: fixture.market,
			session: date,
			asOf: closesAt,
			sessions,
			instruments
		});
		events.push(...scan.events);
	}
	return { events, sessions };
}

function isSnapshot(
	value: unknown,
	instrument: Pick<Instrument, 'id' | 'market'>,
	asOf: string,
	sessions: ReadonlySet<string>,
	basis: PriceBasis = 'raw'
): value is FeatureSnapshot {
	if (!value || typeof value !== 'object') return false;
	const snapshot = value as Partial<FeatureSnapshot>;
	return (
		snapshot.instrument_id === instrument.id &&
		snapshot.market === instrument.market &&
		typeof snapshot.session === 'string' &&
		sessions.has(snapshot.session) &&
		typeof snapshot.available_at === 'string' &&
		Number.isFinite(Date.parse(snapshot.available_at)) &&
		Date.parse(snapshot.available_at) <= Date.parse(asOf) &&
		snapshot.feature_version === OFFLINE_FEATURE_VERSION &&
		snapshot.price_basis === basis &&
		typeof snapshot.input_revision === 'string' &&
		/^sha256:[0-9a-f]{64}$/.test(snapshot.input_revision) &&
		validFeatureMaps(snapshot) &&
		Array.isArray(snapshot.quality_flags) &&
		snapshot.quality_flags.length <= 25 &&
		snapshot.quality_flags.every((flag) => typeof flag === 'string' && flag.length <= 80)
	);
}

export function acceptFeatures(
	fixture: AnalysisFixtureInput,
	value: unknown,
	failures: unknown
): {
	histories: FeatureHistory;
	failures: Record<string, string>;
} {
	const submitted = record(value);
	const reported = record(failures ?? {});
	const instruments = new Set(fixture.histories.map(({ instrument }) => instrument.id));
	if ([...Object.keys(submitted), ...Object.keys(reported)].some((id) => !instruments.has(id))) {
		throw new AnalysisRequestError(
			422,
			'unexpected_instrument',
			'Worker returned an instrument outside this fixture run'
		);
	}
	const history: FeatureHistory = {};
	const rejected: Record<string, string> = {};
	for (const { instrument, bars } of fixture.histories) {
		const rows = submitted[instrument.id];
		const sessions = new Set(
			bars
				.filter(
					({ session, availableAt }) =>
						session <= fixture.session && Date.parse(availableAt) <= Date.parse(fixture.asOf)
				)
				.map(({ session }) => session)
		);
		if (
			reported[instrument.id] ||
			!Array.isArray(rows) ||
			rows.length !== sessions.size ||
			!rows.every(
				(row, index) =>
					isSnapshot(row, instrument, fixture.asOf, sessions) &&
					(index === 0 || row.session > rows[index - 1].session)
			)
		) {
			rejected[instrument.id] = 'invalid_or_missing_features';
			continue;
		}
		history[instrument.id] = rows;
	}
	return { histories: history, failures: rejected };
}

export function acceptPrivateFeatures(
	instruments: readonly Pick<Instrument, 'id' | 'market'>[],
	wire: MarketAnalysisInput,
	value: unknown,
	failures: unknown
): { histories: FeatureHistory; failures: Record<string, string> } {
	const submitted = record(value);
	const reported = record(failures ?? {});
	const byId = new Map(instruments.map((instrument) => [instrument.id, instrument]));
	if ([...Object.keys(submitted), ...Object.keys(reported)].some((key) => !byId.has(key))) {
		throw new AnalysisRequestError(
			422,
			'unexpected_instrument',
			'Worker returned an unexpected instrument'
		);
	}
	const histories: FeatureHistory = {};
	const rejected: Record<string, string> = {};
	const sessions = new Set(wire.calendar.map(({ date }) => date));
	const series = new Map(wire.instruments.map(({ id, bars }) => [id, bars]));
	for (const [id, instrument] of byId) {
		if (!Object.hasOwn(submitted, id) && reported[id] === 'feature_input_invalid') {
			rejected[id] = 'feature_input_invalid';
			continue;
		}
		const rows: unknown = submitted[id];
		const bars = series.get(id);
		if (
			Object.hasOwn(reported, id) ||
			!bars ||
			!Array.isArray(rows) ||
			rows.length !== bars.length
		) {
			throw new AnalysisRequestError(
				422,
				'invalid_features',
				'Worker returned incomplete private features'
			);
		}
		let expectedAt = '';
		for (const [index, bar] of bars.entries()) {
			const row: unknown = rows[index];
			const session = wire.calendar[index];
			const comparison = wire.benchmark_bars?.[index];
			const timestamps = [session.closes_at, bar.available_at];
			if (comparison) timestamps.push(comparison.available_at);
			const normalized = timestamps.map(utcInstant);
			expectedAt = normalized.reduce<string>(
				(latest, time) => (time && time > latest ? time : latest),
				expectedAt
			);
			if (
				!isSnapshot(row, instrument, wire.as_of, sessions, bar.adjustment_policy) ||
				row.session !== bar.session ||
				normalized.some((time) => time === null) ||
				utcInstant(row.available_at) !== expectedAt
			) {
				throw new AnalysisRequestError(
					422,
					'invalid_features',
					'Features do not match the stored analysis input'
				);
			}
		}
		histories[id] = rows;
	}
	return { histories, failures: rejected };
}

export async function persistPartitions(
	bucket: AnalysisBucket,
	run: AnalysisRun,
	histories: FeatureHistory,
	parts: unknown,
	source: 'fixture' | 'private' | 'watchlist' = 'fixture'
): Promise<PartitionReference[]> {
	const expected = new Map<string, number>();
	for (const snapshots of Object.values(histories)) {
		for (const { session } of snapshots) {
			const month = session.slice(0, 7);
			expected.set(month, (expected.get(month) ?? 0) + 1);
		}
	}
	if (!Array.isArray(parts) || parts.length !== expected.size || parts.length > 50) {
		throw new AnalysisRequestError(
			422,
			'invalid_partitions',
			'Worker returned invalid Parquet partition metadata'
		);
	}
	const references: PartitionReference[] = [];
	const directory = { fixture: '', private: 'private/', watchlist: 'private/watchlist/' }[source];
	for (const raw of parts) {
		const part = record(raw);
		const month = textField(part.month, 'partition month', 7);
		const rows = expected.get(month);
		if (!rows || rows !== part.rows) {
			throw new AnalysisRequestError(422, 'invalid_partition', 'Invalid Parquet partition');
		}
		expected.delete(month);
		let bytes: Uint8Array<ArrayBuffer>;
		try {
			bytes = Uint8Array.from(atob(textField(part.data, 'parquet contents', 140_000)), (byte) =>
				byte.charCodeAt(0)
			);
		} catch {
			throw new AnalysisRequestError(422, 'invalid_parquet', 'Invalid Parquet encoding');
		}
		const decoder = new TextDecoder();
		if (
			bytes.length < 12 ||
			decoder.decode(bytes.subarray(0, 4)) !== 'PAR1' ||
			decoder.decode(bytes.subarray(-4)) !== 'PAR1'
		) {
			throw new AnalysisRequestError(422, 'invalid_parquet', 'Invalid Parquet header');
		}
		const hash = await sha256(bytes);
		const key = `${ANALYSIS_PREFIX}${directory}normalized/${run.market}/${month.replace('-', '/')}/${hash}.parquet`;
		await bucket.put(key, bytes, {
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'application/vnd.apache.parquet' },
			sha256: hash
		});
		references.push({ key, sha256: hash, month, rows });
	}
	return references;
}

export class AnalysisWorkspace {
	readonly batch: AnalysisBatchStore<AnalysisPublication>;
	readonly research: FixtureResearchStore;
	readonly bucket: AnalysisBucket;
	readonly db: D1Database;

	constructor(db: D1Database, bucket: AnalysisBucket) {
		this.db = db;
		this.bucket = bucket;
		this.batch = new AnalysisBatchStore(db, bucket, { leaseMs: 120_000 });
		this.research = new FixtureResearchStore(db);
	}

	async enqueue(market: Market, session?: string): Promise<AnalysisRun> {
		const fixture = await loadAnalysisFixture(market, session);
		const artifact = await writeArtifact(this.bucket, 'raw', fixture);
		return this.batch.enqueue({
			market,
			sessionDate: fixture.session,
			inputManifestHash: artifact.hash,
			manifestKey: artifact.key,
			inputCutoffAt: fixture.asOf,
			eligibleInstrumentIds: fixture.histories.map(({ instrument }) => instrument.id),
			featureVersion: OFFLINE_FEATURE_VERSION,
			strategyVersion: V03_ANALYSIS_CONFIG.version
		});
	}

	async requireRun(runKey: string): Promise<AnalysisRun> {
		const run = await this.batch.getRun(runKey);
		if (!run) throw new AnalysisRequestError(404, 'run_not_found', 'Analysis run not found');
		return run;
	}

	async input(run: AnalysisRun): Promise<AnalysisFixtureInput> {
		if (!run.manifestKey) throw new Error('Missing input manifest');
		return readArtifact(this.bucket, run.manifestKey);
	}

	async complete(runKey: string, leaseToken: string, result: Record<string, unknown>) {
		const run = await this.requireRun(runKey);
		if (!(await this.batch.heartbeat(runKey, leaseToken))) {
			throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
		}
		const fixture = await this.input(run);
		const { histories, failures } = acceptFeatures(fixture, result.snapshots, result.failures);
		const partitions = await persistPartitions(this.bucket, run, histories, result.partitions);
		const featureArtifact = await writeArtifact(this.bucket, `features/${run.runKey}`, histories);
		const analysis = analyzeV03Market({
			market: fixture.market,
			session: fixture.session,
			asOf: fixture.asOf,
			sessions: fixture.calendar.map(({ date }) => date),
			instruments: fixture.histories
				.filter(({ instrument }) => Object.hasOwn(histories, instrument.id))
				.map((history) => ({
					instrument_id: history.instrument.id,
					bars: normaliseFixtureHistory(history),
					snapshots: histories[history.instrument.id]
				}))
		});
		const finished = await this.batch.finish(runKey, leaseToken, {
			completedInstrumentIds: Object.keys(histories),
			failures,
			candidateCount: analysis.rankings.length,
			result: {
				analysis,
				historyKey: featureArtifact.key,
				partitions,
				instruments: fixture.histories.map(({ instrument }) => instrument),
				pagination: fixture.pagination,
				notificationPreviews: Object.keys(failures).length
					? undefined
					: previewV03Notifications({
							...replayFixtureEvents(fixture, histories),
							session: fixture.session,
							asOf: fixture.asOf
						})
			}
		});
		if (!finished)
			throw new AnalysisRequestError(
				409,
				'invalid_lease',
				'Analysis lease expired before publishing'
			);
		return finished;
	}

	async history(
		runKey: string
	): Promise<{ fixture: AnalysisFixtureInput; features: FeatureHistory }> {
		const result = await this.batch.getResult(runKey);
		if (!result || result.run.status !== 'complete') {
			throw new AnalysisRequestError(404, 'result_not_found', 'No completed result for this run');
		}
		const [fixture, features] = await Promise.all([
			this.input(result.run),
			readArtifact<FeatureHistory>(this.bucket, result.result.historyKey)
		]);
		return { fixture, features };
	}

	async notifications(runKey: string) {
		const result = await this.batch.getResult(runKey);
		if (result?.run.status === 'complete' && result.result.notificationPreviews) {
			return result.result.notificationPreviews;
		}
		const { fixture, features } = await this.history(runKey);
		return previewV03Notifications({
			...replayFixtureEvents(fixture, features),
			session: fixture.session,
			asOf: fixture.asOf
		});
	}

	async review(runKey: string, instrumentId: string) {
		const result = await this.batch.getResult(runKey);
		const row = result?.result.analysis.instruments.find(
			({ instrument_id }) => instrument_id === instrumentId
		);
		if (!result || result.run.status !== 'complete' || !row?.candidate) {
			throw new AnalysisRequestError(404, 'candidate_not_found', 'Published candidate not found');
		}
		const candidate: V03RankedCandidate | undefined = result.result.analysis.rankings.find(
			(c) => c.instrument_id === instrumentId
		);
		return this.research.review({
			runKey,
			instrumentId,
			market: result.run.market,
			session: result.run.sessionDate,
			strategyVersion: result.run.strategyVersion,
			asOf: result.run.inputCutoffAt,
			researchEnabled: true,
			synthetic: true,
			eligible: candidate?.research_eligible === true,
			evidence: Object.entries(row.snapshot?.features ?? {})
				.filter(
					(entry): entry is [string, number] => entry[1] !== null && Number.isFinite(entry[1])
				)
				.map(([key, value]) => ({ id: `feature:${key}`, value }))
		});
	}
}
