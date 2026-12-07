import type { Bar, Instrument } from '@trendivis/contracts';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	isProviderSession
} from '@trendivis/providers';
import { prepareMarketAnalysisInput, type MarketAnalysisInput } from './market-analysis-input.ts';
import {
	MarketImportStore,
	type ImportedMarketHistory,
	type MarketObservationWindow
} from './market-import-store.ts';
import {
	ANALYSIS_PREFIX,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './v03/artifacts.ts';
import { utcInstant } from './v03/private-research-report.ts';
import { AnalysisRequestError } from './v03/workspace.ts';

type Status = 'queued' | 'ready' | 'excluded';

interface PartStatus {
	status: Status;
	reason: string | null;
	historySessions?: number;
}

interface ReplayMember extends PartStatus {
	code: string;
	instrument: Instrument | null;
}

export interface HistoricalJpReplayFrame {
	id: string;
	session: string;
	asOf: string;
	createdAt: string;
	sourceJobId: string;
	witnessedAt: string;
	sourceHash: string;
	status: 'pending' | 'ready' | 'unavailable';
	processed: number;
	total: number;
	items: ReplayMember[];
	benchmark: PartStatus;
}

interface ReplaySettings {
	session: string;
	asOf: string;
	codes: readonly string[];
}

interface MasterRow {
	code: string;
	inMaster: boolean;
	instrument: Instrument | null;
	hasPrice: boolean;
}

interface DatedCapture {
	jobId: string;
	completedAt: string;
	witnessedAt: string;
	sourceHash: string;
	pagesJson: string;
	pagesMatch: number;
	masterMembers: number;
	membersJson: string;
}

interface CapturePage {
	phase: 'master' | 'prices';
	ordinal: number;
	cursor: string | null;
	nextCursor: string | null;
	observedAt: string;
	rowCount: number;
	skippedCount: number;
	artifactKey: string;
	artifactHash: string;
}

interface ReplayPlan {
	version: 1;
	market: 'JP';
	session: string;
	asOf: string;
	firstConfirmationAt: string;
	nextOpen: string;
	source: {
		jobId: string;
		witnessedAt: string;
		sourceHash: string;
		completedAt: string;
		pages: CapturePage[];
		masterMembers: number;
	};
	benchmark: ReplayMember;
	items: ReplayMember[];
}

interface SourceRevision {
	session: string;
	revision: string;
	availableAt: string;
}

interface SeriesProof {
	version: 1;
	frameId: string;
	position: number;
	instrument: Instrument;
	revisions: SourceRevision[];
	wire: MarketAnalysisInput;
}

interface StoredPart extends ReplayMember {
	position: number;
	artifactKey: string | null;
	storedHistorySessions: number;
}

interface HistorySliceRef {
	startIndex: number;
	barCount: number;
	artifactKey: string;
}

interface HistorySlice {
	version: 1;
	frameId: string;
	position: number;
	startIndex: number;
	instrument: Instrument;
	bars: Bar[];
}

type HistoryRead = { history: ImportedMarketHistory | null } | { slice: HistorySlice };

interface FrameRow {
	id: string;
	session: string;
	asOf: string;
	createdAt: string;
	sourceJobId: string;
	witnessedAt: string;
	sourceHash: string;
	planKey: string;
	partsJson: string;
}

const leaseMs = 120_000;
const requiredSessions = 301;
// Each limited MarketImportStore read returns at least one bar per each of its 20 objects.
const minimumLimitedBars = 20;
const maximumSlices = Math.ceil(requiredSessions / minimumLimitedBars);
const issueCode = /^[A-Z0-9]{4}[0-9]$/;
const digest = /^[a-f0-9]{64}$/;
const planPrefix = 'private/historical-jp-replay/plans';
const partPrefix = (id: string, position: number) =>
	`private/historical-jp-replay/${id}/${position}`;
const slicePrefix = (id: string, position: number, start: number) =>
	`${partPrefix(id, position)}/history/${start}`;
const topix: Instrument = {
	id: 'jquants:TOPIX',
	provider: 'jquants',
	symbol: 'TOPIX',
	name: 'TOPIX',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'index'
};

function invalidSettings(): never {
	throw new AnalysisRequestError(
		400,
		'invalid_historical_replay',
		'Choose a JP decision session, cutoff and 1–5 codes'
	);
}

function unavailableCapture(): never {
	throw new AnalysisRequestError(
		409,
		'historical_capture_unavailable',
		'This session has no complete capture witnessed by the decision cutoff'
	);
}

function normalizeSettings({ session, asOf, codes }: ReplaySettings, now: number) {
	const instant = typeof asOf === 'string' ? utcInstant(asOf) : null;
	const nowInstant = utcInstant(new Date(now).toISOString());
	if (
		!isProviderSession(session) ||
		!instant ||
		!nowInstant ||
		instant > nowInstant ||
		!Array.isArray(codes) ||
		codes.length === 0
	)
		invalidSettings();
	const unique = [...new Set(codes)].sort();
	if (unique.length > 5 || unique.some((code) => typeof code !== 'string' || !issueCode.test(code)))
		invalidSettings();

	const { to } = exchangeCalendarCoverage('JP');
	const calendar = exchangeSessions('JP', session, to);
	const day = calendar?.[0];
	const nextOpen = calendar?.[1]?.opensAt;
	if (!day || day.date !== session || !nextOpen) invalidSettings();

	const firstConfirmationAt = new Date(Date.parse(day.closesAt) + 90 * 60_000).toISOString();
	const earliest = utcInstant(firstConfirmationAt);
	const latest = utcInstant(nextOpen);
	if (!earliest || !latest || instant < earliest || instant >= latest) invalidSettings();
	const cutoff = new Date(Date.parse(instant)).toISOString();
	return {
		session,
		asOf: instant.endsWith('000Z') ? cutoff : instant,
		cutoff,
		codes: unique,
		firstConfirmationAt,
		nextOpen
	};
}

function isInstrument(instrument: Instrument, code: string, benchmark = false) {
	return (
		instrument.id === `jquants:${code}` &&
		instrument.symbol === code &&
		instrument.provider === 'jquants' &&
		instrument.market === 'JP' &&
		instrument.currency === 'JPY' &&
		instrument.mic === 'XTKS' &&
		instrument.timezone === 'Asia/Tokyo' &&
		typeof instrument.name === 'string' &&
		!!instrument.name.trim() &&
		(benchmark
			? instrument.asset === 'index'
			: instrument.asset === 'stock' || instrument.asset === 'etf')
	);
}

function classifyMember({ code, inMaster, instrument, hasPrice }: MasterRow): ReplayMember {
	if (instrument && !isInstrument(instrument, code))
		throw new Error('Invalid historical master instrument');
	const reason = !inMaster
		? 'not_in_master'
		: !instrument
			? 'unsupported_instrument'
			: !hasPrice
				? 'no_indexed_price'
				: null;
	return { code, instrument, reason, status: reason ? 'excluded' : 'queued' };
}

function parseParts(row: FrameRow): [StoredPart, ...StoredPart[]] {
	const parts = JSON.parse(row.partsJson) as StoredPart[];
	const [benchmark, ...items] = parts;
	if (
		benchmark?.position !== 0 ||
		benchmark.code !== topix.symbol ||
		items.length === 0 ||
		items.length > 5 ||
		items.some((item, index) => item.position !== index + 1)
	)
		throw new Error('Historical replay inventory is incomplete');
	return [benchmark, ...items];
}

function partStatus(part: StoredPart): PartStatus {
	return {
		status: part.status,
		reason: part.reason,
		...(part.status === 'queued' && part.storedHistorySessions > 0
			? { historySessions: part.storedHistorySessions }
			: {})
	};
}

function view(row: FrameRow): HistoricalJpReplayFrame {
	const [benchmark, ...items] = parseParts(row);
	const total = items.length + 1;
	const processed =
		Number(benchmark.status !== 'queued') +
		items.filter(({ status }) => status !== 'queued').length;
	const status =
		benchmark.status === 'excluded'
			? 'unavailable'
			: processed !== total
				? 'pending'
				: items.some(({ status }) => status === 'ready')
					? 'ready'
					: 'unavailable';
	return {
		id: row.id,
		session: row.session,
		asOf: row.asOf,
		createdAt: row.createdAt,
		sourceJobId: row.sourceJobId,
		witnessedAt: row.witnessedAt,
		sourceHash: row.sourceHash,
		status,
		processed,
		total,
		items: items.map((item) => ({
			code: item.code,
			instrument: item.instrument,
			...partStatus(item)
		})),
		benchmark: partStatus(benchmark)
	};
}

function toKey(prefix: string, hash: string) {
	return `${ANALYSIS_PREFIX}${prefix}/${hash}.json.gz`;
}

function readSeries(wire: MarketAnalysisInput, position: number) {
	return position === 0 ? wire.benchmark_bars : wire.instruments[0]?.bars;
}

function validWire(
	wire: MarketAnalysisInput,
	instrument: Instrument,
	position: number,
	session: string,
	decisionAsOf: string
) {
	const asOf = utcInstant(wire.as_of);
	const decision = utcInstant(decisionAsOf);
	const bars = readSeries(wire, position);
	return (
		!!asOf &&
		!!decision &&
		asOf <= decision &&
		wire.calendar.at(-1)?.date === session &&
		!!bars &&
		bars.length === requiredSessions &&
		bars.length === wire.calendar.length &&
		(position === 0
			? wire.instruments.length === 0
			: wire.instruments.length === 1 &&
				wire.instruments[0].id === instrument.id &&
				!wire.benchmark_bars) &&
		bars.every((bar, index) => {
			const available = utcInstant(bar.available_at);
			const closesAt = utcInstant(wire.calendar[index].closes_at);
			return (
				bar.session === wire.calendar[index].date &&
				bar.instrument_id === instrument.id &&
				bar.market === 'JP' &&
				bar.currency === 'JPY' &&
				bar.adjustment_policy === (position === 0 ? 'raw' : 'split_adjusted') &&
				available !== null &&
				closesAt !== null &&
				available >= closesAt &&
				available <= asOf
			);
		})
	);
}

function assertRawWindow(
	bars: readonly Bar[],
	windows: readonly MarketObservationWindow[],
	cutoff: string
) {
	const normalizedCutoff = utcInstant(cutoff);
	if (
		!normalizedCutoff ||
		bars.length === 0 ||
		bars.length !== windows.length ||
		bars.some((bar, index) => {
			const window = windows[index];
			const available = utcInstant(bar.availableAt);
			const notBefore = utcInstant(window.notBefore);
			const notAfter = utcInstant(window.notAfter);
			return (
				bar.session !== window.session ||
				!bar.revision ||
				!available ||
				!notBefore ||
				available < notBefore ||
				available > normalizedCutoff ||
				(notAfter && available > notAfter)
			);
		})
	)
		throw new Error('Invalid historical replay price window');
}

export class HistoricalJpReplay {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly now: () => number;
	private readonly history: MarketImportStore;
	private readonly databaseClock: boolean;

	constructor(db: D1Database, bucket: AnalysisBucket, now: () => number = Date.now) {
		this.db = db;
		this.bucket = bucket;
		this.now = now;
		this.history = new MarketImportStore(db, bucket);
		this.databaseClock = now === Date.now;
	}

	private clock(binding: string) {
		return this.databaseClock ? `max(${binding}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` : binding;
	}

	async create(request: ReplaySettings): Promise<HistoricalJpReplayFrame> {
		const settings = normalizeSettings(request, this.now());
		const capture = await this.capture(settings.session, settings.cutoff, settings.codes);
		if (
			!capture ||
			!capture.pagesMatch ||
			(await sha256(new TextEncoder().encode(capture.pagesJson))) !== capture.sourceHash
		)
			unavailableCapture();
		const items = (JSON.parse(capture.membersJson) as MasterRow[]).map(classifyMember);
		const noStock = items.every(({ status }) => status === 'excluded');
		const benchmark: ReplayMember = {
			code: topix.symbol,
			instrument: topix,
			status: noStock ? 'excluded' : 'queued',
			reason: noStock ? 'no_eligible_stocks' : null
		};
		const plan: ReplayPlan = {
			version: 1,
			market: 'JP',
			session: settings.session,
			asOf: settings.asOf,
			firstConfirmationAt: settings.firstConfirmationAt,
			nextOpen: settings.nextOpen,
			source: {
				jobId: capture.jobId,
				witnessedAt: capture.witnessedAt,
				sourceHash: capture.sourceHash,
				completedAt: capture.completedAt,
				pages: JSON.parse(capture.pagesJson) as CapturePage[],
				masterMembers: capture.masterMembers
			},
			benchmark,
			items
		};
		const { key, hash: id } = await writeArtifact(this.bucket, planPrefix, plan);
		const now = new Date(this.now()).toISOString();
		await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO historical_jp_replay_frames
					(id, session_date, cutoff_at, created_at, source_job_id, witnessed_at, source_hash, plan_key)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
				)
				.bind(
					id,
					plan.session,
					plan.asOf,
					now,
					capture.jobId,
					capture.witnessedAt,
					capture.sourceHash,
					key
				),
			...[benchmark, ...items].map(({ code, instrument, status, reason }, position) =>
				this.db
					.prepare(
						`INSERT INTO historical_jp_replay_parts
						(frame_id, position, code, instrument_json, status, reason)
					VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(frame_id, position) DO NOTHING`
					)
					.bind(id, position, code, instrument ? JSON.stringify(instrument) : null, status, reason)
			)
		]);
		const saved = await this.get(id);
		if (!saved) throw new Error('Saved historical replay frame is unavailable');
		return saved;
	}

	private capture(session: string, cutoff: string, codes: readonly string[]) {
		return this.db
			.prepare(
				`SELECT scan.id AS jobId, scan.completed_at AS completedAt,
				witness.witnessed_at AS witnessedAt, witness.pages_sha256 AS sourceHash,
				witness.pages_json AS pagesJson,
				witness.pages_json = (
					SELECT json_group_array(json_object(
						'phase', page.phase, 'ordinal', page.ordinal,
						'cursor', page.input_cursor, 'nextCursor', page.next_cursor,
						'observedAt', page.observed_at, 'rowCount', page.row_count,
						'skippedCount', page.skipped_count, 'artifactKey', page.artifact_key,
						'artifactHash', page.artifact_sha256
					) ORDER BY page.phase, page.ordinal)
					FROM market_jquants_pages AS page WHERE page.job_id = scan.id
				) AS pagesMatch,
				(SELECT count(*) FROM market_jquants_master_entries WHERE job_id = scan.id) AS masterMembers,
				(SELECT json_group_array(json_object(
					'code', picked.value, 'inMaster', json(CASE WHEN master.code IS NULL THEN 'false' ELSE 'true' END),
					'instrument', json(master.instrument_json),
					'hasPrice', json(CASE WHEN price.code IS NULL THEN 'false' ELSE 'true' END)
				) ORDER BY picked.value)
				FROM json_each(?3) AS picked
				LEFT JOIN market_jquants_master_entries AS master ON master.job_id = scan.id AND master.code = picked.value
				LEFT JOIN market_jquants_price_entries AS price ON price.job_id = scan.id AND price.code = master.code) AS membersJson
			FROM market_jquants_completed_scans AS scan
			JOIN market_jquants_capture_witnesses AS witness ON witness.job_id = scan.id
			WHERE scan.session_date = ?1 AND witness.witnessed_at <= ?2 AND scan.completed_at <= witness.witnessed_at
				AND NOT EXISTS (
					SELECT 1 FROM market_jquants_pages AS page WHERE page.job_id = scan.id
					AND (page.session_date <> scan.session_date OR page.observed_at > witness.witnessed_at)
				)`
			)
			.bind(session, cutoff, JSON.stringify(codes))
			.first<DatedCapture>();
	}

	private async frames(id?: string): Promise<FrameRow[]> {
		const filter = id ? 'WHERE id = ?1' : '';
		const { results } = await this.db
			.prepare(
				`WITH latest AS MATERIALIZED (
				SELECT * FROM historical_jp_replay_frames ${filter} ORDER BY created_at DESC, id DESC LIMIT 20
			)
			SELECT id, session_date AS session, cutoff_at AS asOf, created_at AS createdAt,
				source_job_id AS sourceJobId, witnessed_at AS witnessedAt, source_hash AS sourceHash, plan_key AS planKey,
				(SELECT json_group_array(json_object('position', position, 'code', code,
					'instrument', json(instrument_json), 'status', status, 'reason', reason,
					'artifactKey', part.artifact_key,
					'storedHistorySessions', coalesce((SELECT sum(slice.bar_count)
						FROM historical_jp_replay_history_slices AS slice
						WHERE slice.frame_id = part.frame_id AND slice.position = part.position), 0)
				) ORDER BY part.position)
				FROM historical_jp_replay_parts AS part WHERE part.frame_id = latest.id) AS partsJson
			FROM latest ORDER BY created_at DESC, id DESC`
			)
			.bind(...(id ? [id] : []))
			.all<FrameRow>();
		return results;
	}

	async get(id: string): Promise<HistoricalJpReplayFrame | null> {
		if (!digest.test(id)) return null;
		const [row] = await this.frames(id);
		return row ? view(row) : null;
	}

	async list(): Promise<HistoricalJpReplayFrame[]> {
		return (await this.frames()).map(view);
	}

	private async loadPlan(row: FrameRow) {
		if (row.planKey !== toKey(planPrefix, row.id))
			throw new Error('Historical replay plan key mismatch');
		const plan = await readArtifact<ReplayPlan>(this.bucket, row.planKey);
		if (
			plan.version !== 1 ||
			plan.market !== 'JP' ||
			plan.session !== row.session ||
			plan.asOf !== row.asOf ||
			plan.source.jobId !== row.sourceJobId ||
			plan.source.sourceHash !== row.sourceHash ||
			plan.source.witnessedAt !== row.witnessedAt
		)
			throw new Error('Historical replay plan does not match its frame');
		return plan;
	}

	private async seriesHistory(
		frameId: string,
		position: number,
		id: string,
		windows: readonly MarketObservationWindow[],
		cutoff: string
	): Promise<HistoryRead> {
		const { results: refs } = await this.db
			.prepare(
				`SELECT start_index AS startIndex, bar_count AS barCount, artifact_key AS artifactKey
			FROM historical_jp_replay_history_slices WHERE frame_id = ? AND position = ? ORDER BY start_index`
			)
			.bind(frameId, position)
			.all<HistorySliceRef>();
		if (
			windows.length !== requiredSessions ||
			refs.length > maximumSlices ||
			refs.some(
				(slice, index) =>
					slice.startIndex + slice.barCount !== (refs[index + 1]?.startIndex ?? windows.length)
			)
		)
			throw new Error('Invalid historical replay history checkpoints');

		const remaining = refs[0]?.startIndex ?? windows.length;
		if (remaining > 0) {
			const history = await this.history.historicalHistoryAt(
				id,
				windows.slice(0, remaining),
				cutoff
			);
			if (!history || history.totalSessions < remaining) return { history: null };
			const startIndex = remaining - history.bars.length;
			if (
				history.totalSessions !== remaining ||
				history.instrument.id !== id ||
				startIndex < 0 ||
				history.limited !== startIndex > 0 ||
				(history.limited && history.bars.length < minimumLimitedBars) ||
				refs.length >= maximumSlices
			)
				throw new Error('Invalid historical replay history progress');
			assertRawWindow(history.bars, windows.slice(startIndex, remaining), cutoff);
			if (!refs.length && !history.limited) return { history };
			return {
				slice: {
					version: 1,
					frameId,
					position,
					startIndex,
					instrument: history.instrument,
					bars: history.bars
				}
			};
		}

		// At most 16 internal artifacts are read here. No raw market objects are loaded in this advance.
		const slices: HistorySlice[] = [];
		const groupSize = 4;
		for (let offset = 0; offset < refs.length; offset += groupSize) {
			const group = await Promise.all(
				refs
					.slice(offset, offset + groupSize)
					.map(async ({ startIndex, barCount, artifactKey }) => {
						const prefix = `${ANALYSIS_PREFIX}${slicePrefix(frameId, position, startIndex)}/`;
						if (!artifactKey.startsWith(prefix))
							throw new Error('Historical replay history key mismatch');
						const slice = await readArtifact<HistorySlice>(this.bucket, artifactKey);
						if (
							slice.version !== 1 ||
							slice.frameId !== frameId ||
							slice.position !== position ||
							slice.startIndex !== startIndex ||
							slice.instrument.id !== id
						)
							throw new Error('Historical replay history does not match its checkpoint');
						assertRawWindow(slice.bars, windows.slice(startIndex, startIndex + barCount), cutoff);
						return slice;
					})
			);
			slices.push(...group);
		}
		const bars = slices.flatMap(({ bars }) => bars);
		const lastObservedAt = bars.reduce(
			(last, { availableAt }) => (availableAt > last ? availableAt : last),
			''
		);
		const newest = slices.at(-1);
		if (!newest || bars.length !== windows.length)
			throw new Error('Historical replay history is incomplete');
		return {
			history: {
				instrument: newest.instrument,
				bars,
				totalSessions: bars.length,
				limited: false,
				lastObservedAt
			}
		};
	}

	private releaseSeries(id: string, position: number, token: string) {
		return this.db
			.prepare(
				`UPDATE historical_jp_replay_parts SET lease_token = NULL, lease_expires_at = NULL
			WHERE frame_id = ? AND position = ? AND lease_token = ? AND status = 'queued'`
			)
			.bind(id, position, token);
	}

	private async checkpointHistory(slice: HistorySlice, token: string) {
		const { frameId, position, startIndex, bars } = slice;
		const artifact = await writeArtifact(
			this.bucket,
			slicePrefix(frameId, position, startIndex),
			slice
		);
		const now = new Date(this.now()).toISOString();
		await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO historical_jp_replay_history_slices (frame_id, position, start_index, bar_count, artifact_key)
				SELECT ?1, ?2, ?5, ?6, ?7 FROM historical_jp_replay_parts AS part
				WHERE part.frame_id = ?1 AND part.position = ?2 AND part.status = 'queued'
					AND part.lease_token = ?3 AND part.lease_expires_at > ${this.clock('?4')}
					AND ?5 + ?6 = coalesce((
						SELECT min(slice.start_index) FROM historical_jp_replay_history_slices AS slice
						WHERE slice.frame_id = part.frame_id AND slice.position = part.position
					), ?8)`
				)
				.bind(
					frameId,
					position,
					token,
					now,
					startIndex,
					bars.length,
					artifact.key,
					requiredSessions
				),
			this.releaseSeries(frameId, position, token)
		]);
	}

	async advance(id: string): Promise<HistoricalJpReplayFrame | null> {
		if (!digest.test(id)) return null;
		const [row] = await this.frames(id);
		if (!row) return null;
		const before = view(row);
		if (before.status !== 'pending') return before;
		const token = crypto.randomUUID();
		const now = new Date(this.now()).toISOString();
		const bindingClock = this.clock('?3');
		const part = await this.db
			.prepare(
				`UPDATE historical_jp_replay_parts SET lease_token = ?2,
				lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', ${bindingClock}, (?4 / 1000.0) || ' seconds')
			WHERE frame_id = ?1 AND status = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at <= ${bindingClock})
				AND position = (SELECT min(position) FROM historical_jp_replay_parts
					WHERE frame_id = ?1 AND status = 'queued')
			RETURNING position, code`
			)
			.bind(id, token, now, leaseMs)
			.first<{ position: number; code: string }>();
		if (!part) return this.get(id);

		try {
			const plan = await this.loadPlan(row);
			const member = part.position === 0 ? plan.benchmark : plan.items[part.position - 1];
			const instrument = member?.instrument;
			if (member?.code !== part.code || member.status !== 'queued' || !instrument)
				throw new Error('Historical replay series does not match its plan');
			const source: { revisions: SourceRevision[]; checkpoint?: HistorySlice } = { revisions: [] };
			const prepared = await prepareMarketAnalysisInput(
				{
					historyAt: async (...args) => {
						const fetched = await this.seriesHistory(id, part.position, ...args);
						if ('slice' in fetched) {
							source.checkpoint = fetched.slice;
							return null;
						}
						const { history } = fetched;
						source.revisions =
							history?.bars.map(({ session, revision, availableAt }) => ({
								session,
								revision,
								availableAt
							})) ?? [];
						return history;
					}
				},
				instrument,
				row.session,
				row.asOf
			);

			if (source.checkpoint) {
				await this.checkpointHistory(source.checkpoint, token);
				return this.get(id);
			}

			const { input, instrument: historical, preparation } = prepared;
			let artifactKey: string | null = null;
			let reason: string | null = preparation.state;
			if (input && historical) {
				if (
					!isInstrument(historical, part.code, part.position === 0) ||
					preparation.state !== (part.position === 0 ? 'benchmark_ready' : 'bars_ready') ||
					source.revisions.length !== requiredSessions ||
					!validWire(input, instrument, part.position, row.session, row.asOf)
				) {
					throw new Error('Historical replay wire does not match its plan');
				}
				const proof: SeriesProof = {
					version: 1,
					frameId: id,
					position: part.position,
					instrument,
					revisions: source.revisions,
					wire: input
				};
				artifactKey = (await writeArtifact(this.bucket, partPrefix(id, part.position), proof)).key;
				reason = null;
			}

			const at = new Date(this.now()).toISOString();
			if (part.position === 0 && !artifactKey) {
				await this.db
					.prepare(
						`WITH active AS MATERIALIZED (
							SELECT 1 FROM historical_jp_replay_parts WHERE frame_id = ?1 AND position = 0
								AND status = 'queued' AND lease_token = ?2 AND lease_expires_at > ${this.clock('?3')}
						)
						UPDATE historical_jp_replay_parts SET status = 'excluded',
							reason = CASE WHEN position = 0 THEN ?4 ELSE 'benchmark_unavailable' END,
							lease_token = NULL, lease_expires_at = NULL
						WHERE frame_id = ?1 AND status = 'queued' AND EXISTS (SELECT 1 FROM active)`
					)
					.bind(id, token, at, reason)
					.run();
			} else {
				await this.db
					.prepare(
						`UPDATE historical_jp_replay_parts SET status = ?5, reason = ?6, artifact_key = ?7,
							lease_token = NULL, lease_expires_at = NULL
						WHERE frame_id = ?1 AND position = ?2 AND status = 'queued'
							AND lease_token = ?3 AND lease_expires_at > ${this.clock('?4')}`
					)
					.bind(
						id,
						part.position,
						token,
						at,
						artifactKey ? 'ready' : 'excluded',
						reason,
						artifactKey
					)
					.run();
			}
		} catch (error) {
			await this.releaseSeries(id, part.position, token).run();
			throw error;
		}
		return this.get(id);
	}

	async input(id: string): Promise<MarketAnalysisInput | null> {
		if (!digest.test(id)) return null;
		const [row] = await this.frames(id);
		if (!row || view(row).status !== 'ready') return null;
		const plan = await this.loadPlan(row);
		const parts = parseParts(row).filter(({ status }) => status === 'ready');
		const proofs = await Promise.all(
			parts.map(async ({ position, artifactKey }) => {
				const prefix = `${ANALYSIS_PREFIX}${partPrefix(id, position)}/`;
				if (!artifactKey?.startsWith(prefix))
					throw new Error('Historical replay series key mismatch');
				const proof = await readArtifact<SeriesProof>(this.bucket, artifactKey);
				const member = position === 0 ? plan.benchmark : plan.items[position - 1];
				if (
					proof.version !== 1 ||
					proof.frameId !== id ||
					proof.position !== position ||
					JSON.stringify(proof.instrument) !== JSON.stringify(member?.instrument) ||
					!validWire(proof.wire, proof.instrument, position, plan.session, plan.asOf)
				)
					throw new Error('Historical replay series does not match its frame');
				return proof;
			})
		);
		const [benchmark, ...stocks] = proofs;
		const benchmarkBars = benchmark?.wire.benchmark_bars;
		if (!benchmarkBars) throw new Error('Historical replay benchmark proof is missing');
		const calendar = benchmark.wire.calendar;
		const expectedCalendar = JSON.stringify(calendar);
		if (stocks.some(({ wire }) => JSON.stringify(wire.calendar) !== expectedCalendar))
			throw new Error('Historical replay series use different calendars');
		return {
			as_of: plan.asOf,
			calendar,
			instruments: stocks.flatMap(({ wire }) => wire.instruments),
			benchmark_bars: benchmarkBars
		};
	}
}
