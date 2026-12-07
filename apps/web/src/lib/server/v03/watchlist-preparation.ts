import type { Instrument } from '@trendivis/contracts';
import { exchangeSessions, isProviderSession } from '@trendivis/providers';
import { prepareMarketAnalysisInput, type MarketAnalysisInput } from '../market-analysis-input.ts';
import { MarketImportStore } from '../market-import-store.ts';
import {
	ANALYSIS_PREFIX,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './artifacts.ts';
import {
	buildPrivateAnalysisManifest,
	PrivateAnalysisInputError,
	type PrivateAnalysisManifest
} from './private-input.ts';

export const privateWatchlistLimit = 100;
const maxWatchlistInstruments = 4000;
const singleBatchLimit = 5;
const topixId = 'jquants:TOPIX';
const idPattern = /^[a-f0-9]{64}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const membershipSql = (limit: number) => `SELECT symbol FROM market_watchlist
	WHERE provider = 'jquants' AND enabled = 1 AND symbol <> 'TOPIX'
	ORDER BY symbol LIMIT ${limit + 1}`;
const scheduledPreparationLease = (limit: number) => `EXISTS (
	SELECT 1 FROM private_watchlist_schedule AS schedule
	JOIN market_jquants_completed_scans AS scan ON scan.id = schedule.scan_id AND scan.session_date = schedule.session_date
	WHERE schedule.scan_id = ?1 AND schedule.lease_token = ?2 AND schedule.available_at > ?3
		AND schedule.session_date = ?4 AND schedule.status = 'waiting' AND schedule.preparation_id IS NULL
		AND scan.completed_at <= ?5
) AND (SELECT json_group_array('jquants:' || symbol) FROM (${membershipSql(limit)})) = ?6`;

type PartStatus = 'pending' | 'active' | 'ready' | 'excluded';
type PreparationErrorCode = 'invalid_session' | 'watchlist_empty' | 'watchlist_limit';
type MarketHistory = Pick<MarketImportStore, 'getInstrument' | 'historyAt'>;

interface PreparationOptions {
	history?: MarketHistory;
	now?: () => number;
	leaseMs?: number;
	maxInstruments?: number;
}

export interface WatchlistPreparationExclusion {
	instrumentId: string;
	reason: string;
}

export interface WatchlistPreparation {
	id: string;
	session: string;
	asOf: string;
	runKey: string | null;
	instrumentIds: string[];
	status: 'preparing' | 'ready' | 'blocked';
	benchmarkStatus: PartStatus;
	benchmarkExclusion: string | null;
	remaining: number;
	ready: number;
	exclusions: WatchlistPreparationExclusion[];
	active: boolean;
}

export type WatchlistPreparationProgress = Omit<
	WatchlistPreparation,
	'instrumentIds' | 'exclusions'
> & { requested: number; excluded: number };

export interface WatchlistPreparationExclusionPage {
	items: WatchlistPreparationExclusion[];
	nextAfter: number | null;
}

export interface PreparedBenchmark {
	instrument: Instrument;
	input: MarketAnalysisInput;
}

type InputKind = 'benchmark' | 'stock';

export interface WatchlistInputRef<K extends InputKind = InputKind> {
	kind: K;
	instrumentId: string;
	hash: string;
	observedAt: string;
	calendarHash: string;
}

export interface WatchlistChunkPlan {
	version: 2;
	session: string;
	asOf: string;
	inputCutoffAt: string;
	instrumentIds: string[];
	exclusions: WatchlistPreparationExclusion[];
	benchmark: WatchlistInputRef<'benchmark'>;
	stocks: WatchlistInputRef<'stock'>[];
}

export interface PreparedWatchlist {
	id: string;
	session: string;
	asOf: string;
	instrumentIds: string[];
	stocks: PrivateAnalysisManifest[];
	benchmark: PreparedBenchmark;
	exclusions: WatchlistPreparationExclusion[];
}

interface PartRow {
	position: number;
	instrument_id: string;
	status: PartStatus;
	lease_expires_at: string | null;
	artifact_hash: string | null;
	observed_at: string | null;
	calendar_hash: string | null;
	reason: string | null;
}

interface PreparationRow extends PartRow {
	preparation_id: string;
	session_date: string;
	input_cutoff_at: string;
	input_version: 1 | 2;
	run_key: string | null;
}

interface ProgressRow {
	id: string;
	session_date: string;
	input_cutoff_at: string;
	run_key: string | null;
	benchmark_status: PartStatus;
	benchmark_exclusion: string | null;
	requested_count: number;
	ready_count: number;
	excluded_count: number;
	active: number;
}

function preparationStatus(benchmark: PartStatus, remaining: number) {
	if (benchmark === 'excluded') return 'blocked';
	return benchmark === 'ready' && remaining === 0 ? 'ready' : 'preparing';
}

const exclusionsPageSize = 50;
const activePartLease = `preparation_id = ? AND position = ? AND status = 'active'
	AND lease_token = ? AND lease_expires_at > ?`;

export class WatchlistPreparationError extends Error {
	readonly status: 400 | 409;
	readonly code: PreparationErrorCode;

	constructor(
		status: WatchlistPreparationError['status'],
		code: PreparationErrorCode,
		message: string
	) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

function isTopix(instrument: Instrument): boolean {
	return (
		instrument.id === topixId &&
		instrument.provider === 'jquants' &&
		instrument.market === 'JP' &&
		instrument.currency === 'JPY' &&
		instrument.asset === 'index'
	);
}

function exclusionsOf(parts: readonly PartRow[]): WatchlistPreparationExclusion[] {
	return parts.flatMap(({ instrument_id, reason }) =>
		reason ? [{ instrumentId: instrument_id, reason }] : []
	);
}

function artifactPrefix(id: string, position: number) {
	return `private/watchlist-parts/${id}/${position}`;
}

function canonicalPartPrefix(kind: InputKind) {
	return `private/watchlist-input/v2/${kind}`;
}

async function inputMetadata(input: MarketAnalysisInput) {
	return {
		observedAt: input.as_of,
		calendarHash: await sha256(new TextEncoder().encode(JSON.stringify(input.calendar)))
	};
}

function inputRef<K extends InputKind>(kind: K, part: PartRow): WatchlistInputRef<K> {
	const { instrument_id, artifact_hash, observed_at, calendar_hash } = part;
	if (
		part.status !== 'ready' ||
		!artifact_hash ||
		!idPattern.test(artifact_hash) ||
		!calendar_hash ||
		!idPattern.test(calendar_hash) ||
		!observed_at ||
		!utcTimestamp.test(observed_at) ||
		!Number.isFinite(Date.parse(observed_at))
	)
		throw new Error('Missing canonical watchlist input metadata');
	return {
		kind,
		instrumentId: instrument_id,
		hash: artifact_hash,
		observedAt: observed_at,
		calendarHash: calendar_hash
	};
}

export class PrivateWatchlistPreparationStore {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly history: MarketHistory;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly maxInstruments: number;

	constructor(db: D1Database, bucket: AnalysisBucket, options: PreparationOptions = {}) {
		this.db = db;
		this.bucket = bucket;
		this.history = options.history ?? new MarketImportStore(db, bucket);
		this.now = options.now ?? Date.now;
		this.leaseMs = options.leaseMs ?? 120_000;
		this.maxInstruments = options.maxInstruments ?? privateWatchlistLimit;
		if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs < 1) {
			throw new Error('Invalid watchlist preparation lease');
		}
		if (
			!Number.isSafeInteger(this.maxInstruments) ||
			this.maxInstruments < 1 ||
			this.maxInstruments > maxWatchlistInstruments
		)
			throw new Error('Invalid watchlist preparation limit');
	}

	private async selectMembership(session: string, asOf: string, scheduleId?: string) {
		const cutoff = Date.parse(asOf);
		if (
			!isProviderSession(session) ||
			!exchangeSessions('JP', session, session)?.length ||
			!Number.isFinite(cutoff) ||
			!utcTimestamp.test(asOf) ||
			!isProviderSession(asOf.slice(0, 10))
		) {
			throw new WatchlistPreparationError(400, 'invalid_session', 'Select a Japanese trading date');
		}
		const { results } = await this.db
			.prepare(membershipSql(this.maxInstruments))
			.all<{ symbol: string }>();
		if (results.length === 0) {
			throw new WatchlistPreparationError(
				409,
				'watchlist_empty',
				'Enable Japanese watchlist symbols first'
			);
		}
		if (results.length > this.maxInstruments) {
			throw new WatchlistPreparationError(
				409,
				'watchlist_limit',
				'Select a smaller Japanese watchlist'
			);
		}
		const instrumentIds = results.map(({ symbol }) => `jquants:${symbol}`);
		const frozenCutoff = new Date(cutoff).toISOString();
		const inputVersion: PreparationRow['input_version'] =
			instrumentIds.length > singleBatchLimit ? 2 : 1;
		const identity = [inputVersion, session, frozenCutoff, topixId, instrumentIds];
		if (scheduleId !== undefined) identity.push(scheduleId);
		const id = await sha256(new TextEncoder().encode(JSON.stringify(identity)));
		return { id, asOf: frozenCutoff, instrumentIds, inputVersion };
	}

	private async createFrozen(session: string, asOf: string): Promise<string> {
		const {
			id,
			asOf: frozenCutoff,
			instrumentIds,
			inputVersion
		} = await this.selectMembership(session, asOf);
		await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparations (id, session_date, input_cutoff_at, input_version)
					VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`
				)
				.bind(id, session, frozenCutoff, inputVersion),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparation_parts (preparation_id, position, instrument_id)
				SELECT ?, key, value FROM json_each(?) WHERE TRUE
				ON CONFLICT (preparation_id, position) DO NOTHING`
				)
				.bind(id, JSON.stringify([topixId, ...instrumentIds])),
			this.initProgress(id, instrumentIds.length)
		]);
		return id;
	}

	async create(session: string, asOf: string): Promise<WatchlistPreparation> {
		const preparation = await this.get(await this.createFrozen(session, asOf));
		if (!preparation) throw new Error('Watchlist preparation was not stored');
		return preparation;
	}

	async createProgress(session: string, asOf: string): Promise<WatchlistPreparationProgress> {
		const preparation = await this.getProgress(await this.createFrozen(session, asOf));
		if (!preparation) throw new Error('Watchlist preparation was not stored');
		return preparation;
	}

	private initProgress(id: string, requested: number): D1PreparedStatement {
		return this.db
			.prepare(
				`INSERT INTO private_watchlist_preparation_progress (preparation_id, requested_count)
				SELECT ?1, ?2 WHERE EXISTS (
					SELECT 1 FROM private_watchlist_preparation_parts WHERE preparation_id = ?1 AND position = 0
				) ON CONFLICT (preparation_id) DO NOTHING`
			)
			.bind(id, requested);
	}

	async freezeScheduled(
		lease: { id: string; token: string; session: string },
		asOf: string
	): Promise<boolean> {
		const benchmark = await this.prepareBenchmark(lease.session, asOf);
		const selection = await this.selectMembership(lease.session, asOf, lease.id);
		const { hash, metadata } = await this.stagePart(
			selection.id,
			0,
			selection.inputVersion,
			benchmark
		);
		const fence = [
			lease.id,
			lease.token,
			this.now(),
			lease.session,
			selection.asOf,
			JSON.stringify(selection.instrumentIds)
		] as const;
		const leaseFence = scheduledPreparationLease(this.maxInstruments);
		const [, , attachment] = await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparations (id, session_date, input_cutoff_at, input_version)
					SELECT ?7, ?4, ?5, ?8 WHERE ${leaseFence}
				ON CONFLICT (id) DO NOTHING`
				)
				.bind(...fence, selection.id, selection.inputVersion),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparation_parts
					(preparation_id, position, instrument_id, status, artifact_hash, observed_at, calendar_hash)
				SELECT ?7, key, value, CASE WHEN key = 0 THEN 'ready' ELSE 'pending' END,
						CASE WHEN key = 0 THEN ?9 END, CASE WHEN key = 0 THEN ?10 END,
						CASE WHEN key = 0 THEN ?11 END FROM json_each(?8)
				WHERE ${leaseFence}
				ON CONFLICT (preparation_id, position) DO NOTHING`
				)
				.bind(
					...fence,
					selection.id,
					JSON.stringify([topixId, ...selection.instrumentIds]),
					hash,
					metadata?.observedAt ?? null,
					metadata?.calendarHash ?? null
				),
			this.db
				.prepare(
					`UPDATE private_watchlist_schedule SET preparation_id = ?7, status = 'preparing',
				available_at = ?3, lease_token = NULL, attempts = 0, reason = NULL
				WHERE scan_id = ?1 AND ${leaseFence}
				RETURNING scan_id`
				)
				.bind(...fence, selection.id),
			this.initProgress(selection.id, selection.instrumentIds.length)
		]);
		return attachment.results.length > 0;
	}

	private async parts(id: string | null): Promise<PreparationRow[]> {
		if (id !== null && !idPattern.test(id)) return [];
		const { results } = await this.db
			.prepare(
				`SELECT part.*, parent.session_date, parent.input_cutoff_at, parent.input_version, parent.run_key
			FROM private_watchlist_preparations AS parent
			JOIN private_watchlist_preparation_parts AS part ON part.preparation_id = parent.id
				WHERE parent.id = coalesce(?, (
					SELECT id FROM private_watchlist_preparations ORDER BY input_cutoff_at DESC, id DESC LIMIT 1
				)) ORDER BY part.position`
			)
			.bind(id)
			.all<PreparationRow>();
		return results;
	}

	private summarize(parts: PreparationRow[]): WatchlistPreparation | null {
		const [benchmark, ...stocks] = parts;
		if (!benchmark) return null;
		const remaining = stocks.filter(
			({ status }) => status === 'pending' || status === 'active'
		).length;
		const now = new Date(this.now()).toISOString();
		return {
			id: benchmark.preparation_id,
			session: benchmark.session_date,
			asOf: benchmark.input_cutoff_at,
			runKey: benchmark.run_key,
			instrumentIds: stocks.map(({ instrument_id }) => instrument_id),
			status: preparationStatus(benchmark.status, remaining),
			benchmarkStatus: benchmark.status,
			benchmarkExclusion: benchmark.reason,
			remaining,
			ready: stocks.filter(({ status }) => status === 'ready').length,
			exclusions: exclusionsOf(stocks),
			active: parts.some(
				({ lease_expires_at }) => lease_expires_at !== null && lease_expires_at > now
			)
		};
	}

	async get(id: string): Promise<WatchlistPreparation | null> {
		return this.summarize(await this.parts(id));
	}

	async latest(): Promise<WatchlistPreparation | null> {
		return this.summarize(await this.parts(null));
	}

	getProgress(id: string): Promise<WatchlistPreparationProgress | null> {
		return idPattern.test(id) ? this.progress(id) : Promise.resolve(null);
	}

	latestProgress(): Promise<WatchlistPreparationProgress | null> {
		return this.progress(null);
	}

	private async progress(id: string | null): Promise<WatchlistPreparationProgress | null> {
		const row = await this.db
			.prepare(
				`SELECT parent.id, parent.session_date, parent.input_cutoff_at, parent.run_key,
					benchmark.status AS benchmark_status, benchmark.reason AS benchmark_exclusion,
					progress.requested_count, progress.ready_count, progress.excluded_count,
					EXISTS (
						SELECT 1 FROM private_watchlist_preparation_parts AS active
						WHERE active.preparation_id = parent.id AND active.status = 'active'
							AND active.lease_expires_at > ?2
					) AS active
				FROM private_watchlist_preparations AS parent
				JOIN private_watchlist_preparation_parts AS benchmark
					ON benchmark.preparation_id = parent.id AND benchmark.position = 0
				JOIN private_watchlist_preparation_progress AS progress ON progress.preparation_id = parent.id
				WHERE parent.id = coalesce(?1, (
					SELECT id FROM private_watchlist_preparations ORDER BY input_cutoff_at DESC, id DESC LIMIT 1
				))`
			)
			.bind(id, new Date(this.now()).toISOString())
			.first<ProgressRow>();
		if (!row) return null;
		const remaining = row.requested_count - row.ready_count - row.excluded_count;
		return {
			id: row.id,
			session: row.session_date,
			asOf: row.input_cutoff_at,
			runKey: row.run_key,
			status: preparationStatus(row.benchmark_status, remaining),
			benchmarkStatus: row.benchmark_status,
			benchmarkExclusion: row.benchmark_exclusion,
			requested: row.requested_count,
			remaining,
			ready: row.ready_count,
			excluded: row.excluded_count,
			active: Boolean(row.active)
		};
	}

	async listExclusions(id: string, after = 0): Promise<WatchlistPreparationExclusionPage> {
		if (!Number.isSafeInteger(after) || after < 0) throw new RangeError('Invalid exclusion cursor');
		if (!idPattern.test(id)) return { items: [], nextAfter: null };
		const { results } = await this.db
			.prepare(
				`SELECT position, instrument_id, reason FROM private_watchlist_preparation_parts
				WHERE preparation_id = ? AND status = 'excluded' AND position > 0 AND position > ?
				ORDER BY position LIMIT ?`
			)
			.bind(id, after, exclusionsPageSize + 1)
			.all<{ position: number; instrument_id: string; reason: string }>();
		const page = results.slice(0, exclusionsPageSize);
		return {
			items: page.map(({ instrument_id, reason }) => ({ instrumentId: instrument_id, reason })),
			nextAfter: results.length > exclusionsPageSize ? (page.at(-1)?.position ?? null) : null
		};
	}

	async getAttachedRunKey(id: string): Promise<string | null> {
		if (!idPattern.test(id)) return null;
		const row = await this.db
			.prepare('SELECT run_key FROM private_watchlist_preparations WHERE id = ?')
			.bind(id)
			.first<{ run_key: string | null }>();
		return row?.run_key ?? null;
	}

	async attachRun(id: string, runKey: string): Promise<void> {
		if (!idPattern.test(id) || !idPattern.test(runKey))
			throw new Error('Invalid attachment identity');
		const attached = await this.db
			.prepare(
				`UPDATE private_watchlist_preparations SET run_key = ?2
				WHERE id = ?1 AND (run_key IS NULL OR run_key = ?2)
					AND EXISTS (SELECT 1 FROM analysis_runs
						WHERE run_key = ?2 AND source = 'private' AND scope = 'watchlist' AND market = 'JP'
							AND session_date = private_watchlist_preparations.session_date)
				RETURNING id`
			)
			.bind(id, runKey)
			.first<{ id: string }>();
		if (!attached) throw new Error('Could not attach the watchlist analysis run');
	}

	private async prepareBenchmark(session: string, asOf: string): Promise<PreparedBenchmark> {
		const instrument = await this.history.getInstrument(topixId);
		if (!instrument) {
			throw new PrivateAnalysisInputError(
				404,
				'private_analysis_instrument_not_found',
				'Imported TOPIX not found'
			);
		}
		if (!isTopix(instrument)) {
			throw new PrivateAnalysisInputError(
				422,
				'private_analysis_invalid_benchmark',
				'TOPIX identity is invalid'
			);
		}
		const {
			input,
			instrument: historical,
			preparation
		} = await prepareMarketAnalysisInput(this.history, instrument, session, asOf);
		if (!input || !historical) {
			throw new PrivateAnalysisInputError(
				409,
				'private_analysis_benchmark_not_ready',
				'Confirmed TOPIX history is required',
				preparation
			);
		}
		const observedAt = Date.parse(input.as_of);
		if (
			!isTopix(historical) ||
			preparation.state !== 'benchmark_ready' ||
			!(observedAt <= Date.parse(asOf)) ||
			input.calendar.at(-1)?.date !== session ||
			input.benchmark_bars?.length !== input.calendar.length ||
			input.benchmark_bars.some(
				(bar, index) =>
					bar.adjustment_policy !== 'raw' ||
					bar.session !== input.calendar[index].date ||
					Date.parse(bar.available_at) > observedAt
			)
		) {
			throw new PrivateAnalysisInputError(
				422,
				'private_analysis_invalid_benchmark',
				'TOPIX history does not match the preparation'
			);
		}
		return { instrument: historical, input };
	}

	private async stagePart(
		id: string,
		position: number,
		version: 1 | 2,
		value: PreparedBenchmark | PrivateAnalysisManifest
	) {
		const kind = 'input' in value ? 'benchmark' : 'stock';
		const prefix = version === 2 ? canonicalPartPrefix(kind) : artifactPrefix(id, position);
		const { hash } = await writeArtifact(this.bucket, prefix, value);
		const metadata =
			version === 2 ? await inputMetadata('input' in value ? value.input : value.wire) : undefined;
		return { hash, metadata };
	}

	async advance(id: string): Promise<WatchlistPreparation | null> {
		await this.advancePart(id);
		return this.get(id);
	}

	async advanceProgress(id: string): Promise<WatchlistPreparationProgress | null> {
		await this.advancePart(id);
		return this.getProgress(id);
	}

	private async advancePart(id: string): Promise<void> {
		if (!idPattern.test(id)) return;
		const now = this.now();
		const token = crypto.randomUUID();
		const part = await this.db
			.prepare(
				`UPDATE private_watchlist_preparation_parts
			SET status = 'active', lease_token = ?2, lease_expires_at = ?3
				WHERE preparation_id = ?1 AND position = (
					SELECT position FROM private_watchlist_preparation_parts
				WHERE preparation_id = ?1 AND status IN ('pending', 'active')
					ORDER BY position LIMIT 1
			) AND (status = 'pending' OR lease_expires_at <= ?4)
				AND EXISTS (SELECT 1 FROM private_watchlist_preparation_parts
					WHERE preparation_id = ?1 AND position = 0 AND status <> 'excluded')
				RETURNING position, instrument_id,
					(SELECT input_version FROM private_watchlist_preparations WHERE id = ?1) AS input_version,
					(SELECT session_date FROM private_watchlist_preparations WHERE id = ?1) AS session_date,
					(SELECT input_cutoff_at FROM private_watchlist_preparations WHERE id = ?1) AS input_cutoff_at`
			)
			.bind(id, token, new Date(now + this.leaseMs).toISOString(), new Date(now).toISOString())
			.first<
				Pick<
					PreparationRow,
					'position' | 'instrument_id' | 'input_version' | 'session_date' | 'input_cutoff_at'
				>
			>();
		if (!part) return;

		const { session_date: session, input_cutoff_at: asOf } = part;
		let hash: string | null = null;
		let reason: string | null = null;
		let metadata: Awaited<ReturnType<typeof inputMetadata>> | undefined;
		try {
			const value =
				part.position === 0
					? await this.prepareBenchmark(session, asOf)
					: await buildPrivateAnalysisManifest(this.history, part.instrument_id, session, asOf);
			({ hash, metadata } = await this.stagePart(id, part.position, part.input_version, value));
		} catch (error) {
			if (!(error instanceof PrivateAnalysisInputError)) {
				await this.closePart(id, part.position, token, 'pending', null, null);
				throw error;
			}
			reason = error.preparation?.state ?? error.code;
		}
		await this.closePart(
			id,
			part.position,
			token,
			hash ? 'ready' : 'excluded',
			hash,
			reason,
			metadata
		);
	}

	private async closePart(
		id: string,
		position: number,
		token: string,
		status: 'pending' | 'ready' | 'excluded',
		hash: string | null,
		reason: string | null,
		metadata?: Awaited<ReturnType<typeof inputMetadata>>
	) {
		const lease = [id, position, token, new Date(this.now()).toISOString()] as const;
		const close = this.db
			.prepare(
				`UPDATE private_watchlist_preparation_parts
					SET status = ?, artifact_hash = ?, reason = ?, lease_token = NULL, lease_expires_at = NULL,
						observed_at = ?, calendar_hash = ?
				WHERE ${activePartLease}`
			)
			.bind(
				status,
				hash,
				reason,
				metadata?.observedAt ?? null,
				metadata?.calendarHash ?? null,
				...lease
			);
		if (position === 0 || status === 'pending') {
			await close.run();
			return;
		}
		// Both statements see the same lease and cutoff. A stale writer changes neither the
		// compact counters nor the canonical part, and a failed transaction rolls back both.
		await this.db.batch([
			this.db
				.prepare(
					`UPDATE private_watchlist_preparation_progress
					SET ready_count = ready_count + ?, excluded_count = excluded_count + ?
					WHERE preparation_id = ? AND EXISTS (
						SELECT 1 FROM private_watchlist_preparation_parts WHERE ${activePartLease}
					)`
				)
				.bind(Number(status === 'ready'), Number(status === 'excluded'), id, ...lease),
			close
		]);
	}

	private readPart<T>(id: string, part: PartRow): Promise<T> {
		if (!part.artifact_hash || !idPattern.test(part.artifact_hash))
			throw new Error('Missing preparation part hash');
		return readArtifact(
			this.bucket,
			`${ANALYSIS_PREFIX}${artifactPrefix(id, part.position)}/${part.artifact_hash}.json.gz`
		);
	}

	async readChunkPlan(id: string): Promise<WatchlistChunkPlan | null> {
		const parts = await this.parts(id);
		const preparation = this.summarize(parts);
		if (preparation?.status !== 'ready' || parts[0].input_version !== 2) return null;
		const [benchmarkPart, ...stockParts] = parts;
		const benchmark = inputRef('benchmark', benchmarkPart);
		if (benchmark.instrumentId !== topixId)
			throw new Error('Invalid watchlist benchmark reference');
		const stocks = stockParts
			.filter(({ status }) => status === 'ready')
			.map((part) => inputRef('stock', part));
		const observedAt = Math.max(
			...[benchmark, ...stocks].map(({ observedAt }) => Date.parse(observedAt))
		);
		if (
			observedAt > Date.parse(preparation.asOf) ||
			stocks.some(({ calendarHash }) => calendarHash !== benchmark.calendarHash)
		) {
			throw new Error('Watchlist input references do not share a confirmed calendar and cutoff');
		}
		return {
			version: 2,
			session: preparation.session,
			asOf: new Date(observedAt).toISOString(),
			inputCutoffAt: preparation.asOf,
			instrumentIds: preparation.instrumentIds,
			exclusions: preparation.exclusions,
			benchmark,
			stocks
		};
	}

	readInputRef(ref: WatchlistInputRef<'benchmark'>): Promise<PreparedBenchmark>;
	readInputRef(ref: WatchlistInputRef<'stock'>): Promise<PrivateAnalysisManifest>;
	readInputRef(ref: WatchlistInputRef): Promise<PreparedBenchmark | PrivateAnalysisManifest>;
	async readInputRef(ref: WatchlistInputRef): Promise<PreparedBenchmark | PrivateAnalysisManifest> {
		if (!idPattern.test(ref.hash) || (ref.kind !== 'benchmark' && ref.kind !== 'stock')) {
			throw new Error('Invalid canonical watchlist input reference');
		}
		const part = await readArtifact<PreparedBenchmark | PrivateAnalysisManifest>(
			this.bucket,
			`${ANALYSIS_PREFIX}${canonicalPartPrefix(ref.kind)}/${ref.hash}.json.gz`
		);
		let input: MarketAnalysisInput;
		if (ref.kind === 'benchmark' && 'input' in part && isTopix(part.instrument)) {
			input = part.input;
		} else if (
			ref.kind === 'stock' &&
			'wire' in part &&
			part.version === 1 &&
			part.market === 'JP' &&
			part.asOf === part.wire.as_of &&
			part.session === part.wire.calendar.at(-1)?.date &&
			part.wire.instruments.length === 1 &&
			part.wire.instruments[0].id === part.instrument.id &&
			part.wire.benchmark_bars === undefined
		) {
			input = part.wire;
		} else throw new Error('Invalid canonical watchlist input');
		const { observedAt, calendarHash } = await inputMetadata(input);
		if (
			part.instrument.id !== ref.instrumentId ||
			observedAt !== ref.observedAt ||
			calendarHash !== ref.calendarHash
		) {
			throw new Error('Canonical watchlist input does not match its reference');
		}
		return part;
	}

	async readPrepared(id: string): Promise<PreparedWatchlist | null> {
		const parts = await this.parts(id);
		const preparation = this.summarize(parts);
		if (preparation?.status !== 'ready') return null;
		const [benchmarkPart, ...stockParts] = parts;
		if (benchmarkPart.input_version === 2) {
			const plan = await this.readChunkPlan(id);
			if (!plan) throw new Error('Missing canonical watchlist plan');
			const benchmark = await this.readInputRef(plan.benchmark);
			const stocks: PrivateAnalysisManifest[] = [];
			for (const stock of plan.stocks) stocks.push(await this.readInputRef(stock));
			return {
				id,
				session: plan.session,
				asOf: plan.inputCutoffAt,
				instrumentIds: plan.instrumentIds,
				exclusions: plan.exclusions,
				benchmark,
				stocks
			};
		}
		const benchmark = await this.readPart<PreparedBenchmark>(id, benchmarkPart);
		const stocks = await Promise.all(
			stockParts
				.filter(({ status }) => status === 'ready')
				.map(async (part) => {
					const stock = await this.readPart<PrivateAnalysisManifest>(id, part);
					if (stock.instrument.id !== part.instrument_id || stock.session !== preparation.session) {
						throw new Error('Watchlist artifact does not match its preparation');
					}
					return stock;
				})
		);
		if (
			!isTopix(benchmark.instrument) ||
			benchmark.input.calendar.at(-1)?.date !== preparation.session
		) {
			throw new Error('Benchmark artifact does not match its preparation');
		}
		const { session, asOf, instrumentIds, exclusions } = preparation;
		return { id, session, asOf, instrumentIds, stocks, benchmark, exclusions };
	}
}
