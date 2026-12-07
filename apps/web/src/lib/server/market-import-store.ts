import type { Bar, Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { MarketJQuantsPageStore, type JQuantsPagePart } from './market-jquants-page-store.ts';
import { sha256 } from './v03/artifacts.ts';

const artifactPrefix = 'market-data/v1/';
const maxImportBars = 366;
const maxHistoryArtifacts = 20;
const maxArchiveRevisions = 366;
const maxArchiveSourceArtifacts = 32;
const maxListedHistoryMonths = 120;
const simultaneousArtifactReads = 5;
const witnessReadsPerBatch = 16;
const sessionPattern = /^\d{4}-\d{2}-\d{2}$/;
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const historicalInstrumentPattern = /^jquants:(?:[A-Z0-9]{4}[0-9]|TOPIX)$/;
const topixImportFence = `EXISTS (
	SELECT 1 FROM market_topix_backfill_runs AS run
	JOIN market_topix_backfill_windows AS work
		ON work.run_id = run.run_id AND work.ordinal = run.cursor
	WHERE run.run_id = ? AND run.mode = 'live' AND run.status = 'running'
		AND run.lease_token = ? AND run.lease_expires_at > round(unixepoch('subsec') * 1000)
		AND work.ordinal = ? AND work.status = 'pending' AND work.verify_only = 0
		AND work.import_id = ? AND work.from_session = ? AND work.to_session = ?
)`;
const utcTimestamp =
	/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6}))?(?:Z|\+00:00)$/;

interface MarketBucket {
	get(key: string): Promise<Pick<R2ObjectBody, 'arrayBuffer'> | null>;
	put(
		key: string,
		value: Uint8Array<ArrayBuffer>,
		options: { onlyIf: { etagDoesNotMatch: string }; httpMetadata: { contentType: string } }
	): Promise<unknown>;
}

export interface MarketImport {
	instrument: Instrument;
	bars: readonly Bar[];
	from: string;
	to: string;
	requests: number;
	observedAt: string;
}

export interface MarketTopixImportLease {
	runId: string;
	ordinal: number;
	leaseToken: string;
}

export class MarketTopixImportLeaseError extends Error {
	constructor() {
		super('Native TOPIX import lease no longer authorizes this window');
		this.name = 'MarketTopixImportLeaseError';
	}
}

export interface MarketImportSummary {
	id: string;
	instrument: Instrument;
	from: string;
	to: string;
	requests: number;
	observedAt: string;
	received: number;
	stored: number;
	duplicates: number;
}

export interface ImportedMarketHistory {
	instrument: Instrument;
	bars: Bar[];
	totalSessions: number;
	limited: boolean;
	lastObservedAt: string;
}

export interface MarketHistoryCompaction {
	instrumentId: string;
	month: string;
	status: 'compacted' | 'unchanged' | 'limited';
	revisions: number;
	sourceArtifacts: number;
}

export interface MarketObservationWindow {
	session: string;
	notBefore: string;
	notAfter?: string;
}

interface HistorySelection {
	sessions: readonly MarketObservationWindow[];
	asOf: string;
	verified?: boolean;
}

type InstrumentRow = { instrument_json: string };
type JobRow = InstrumentRow & {
	id: string;
	from_session: string;
	to_session: string;
	request_count: number;
	observed_at: string;
	received: number;
	stored: number;
};
type RevisionIdentity = Pick<Bar, 'session' | 'revision'>;
type ArtifactPointer = RevisionIdentity & {
	artifact_key: string;
	bar_offset: number;
	part_json: string | null;
};
type HistoryRow = InstrumentRow &
	ArtifactPointer & {
		total_sessions: number;
		available_at: string;
		first_available_at: string;
		source_part_json?: string | null;
		witness_hash?: string | null;
		witnessed_at?: string | null;
	};
type ImportArtifact = { instrumentId: string; bars: Omit<Bar, 'availableAt'>[] };
type ScheduledCapture = { hash: string; at: string; part: JQuantsPagePart };

function indexedBar(artifacts: Map<string, ImportArtifact>, pointer: ArtifactPointer) {
	const bar = artifacts.get(pointer.artifact_key)?.bars[pointer.bar_offset];
	if (bar?.session !== pointer.session || bar.revision !== pointer.revision) {
		throw new Error('Market artifact does not match its index');
	}
	return bar;
}

function boundLimit(value: number, fallback: number, maximum: number): number {
	return Number.isFinite(value) ? Math.max(1, Math.min(maximum, Math.trunc(value))) : fallback;
}

function parseInstrument(row: InstrumentRow): Instrument {
	return JSON.parse(row.instrument_json) as Instrument;
}

function historicalTimestamp(value: string, lowerBound = false): string {
	const match = utcTimestamp.exec(value);
	if (!match || !isProviderSession(match[1]))
		throw new RangeError('Historical price selection requires a valid UTC timestamp');
	// Stored observations have millisecond precision. Round lower bounds up and upper bounds
	// down so neither admits an observation outside a narrower interval.
	const adjustment = lowerBound && Number(match[2]?.slice(3)) > 0 ? 1 : 0;
	const normalized = new Date(Date.parse(value) + adjustment).toISOString();
	if (!isProviderSession(normalized.slice(0, 10)))
		throw new RangeError('Historical price timestamp exceeds the supported date range');
	return normalized;
}

function capturePage(part: JQuantsPagePart) {
	return JSON.stringify({
		phase: part.phase,
		ordinal: part.ordinal,
		cursor: part.cursor,
		nextCursor: part.nextCursor,
		observedAt: part.observedAt,
		rowCount: part.rowCount,
		skippedCount: part.skipped,
		artifactKey: part.key,
		artifactHash: part.hash
	});
}

function summarize(row: JobRow): MarketImportSummary {
	return {
		id: row.id,
		instrument: parseInstrument(row),
		from: row.from_session,
		to: row.to_session,
		requests: row.request_count,
		observedAt: row.observed_at,
		received: row.received,
		stored: row.stored,
		duplicates: row.received - row.stored
	};
}

function validateImport(input: MarketImport): string {
	const { instrument, bars, from, to, requests, observedAt } = input;
	const time = Date.parse(observedAt);
	if (
		!['jquants', 'eodhd'].includes(instrument.provider) ||
		!instrument.id.startsWith(`${instrument.provider}:`) ||
		!sessionPattern.test(from) ||
		!sessionPattern.test(to) ||
		from > to ||
		!Number.isFinite(time) ||
		!Number.isSafeInteger(requests) ||
		requests < 0 ||
		bars.length > maxImportBars
	) {
		throw new Error('Invalid market import');
	}
	for (const bar of bars) {
		if (
			!sessionPattern.test(bar.session) ||
			bar.session < from ||
			bar.session > to ||
			!bar.revision ||
			!Number.isFinite(Date.parse(bar.availableAt))
		) {
			throw new Error('Invalid market bar identity');
		}
	}
	return new Date(time).toISOString();
}

function validateTopixAuthorization(
	input: MarketImport,
	id: string | undefined,
	lease: MarketTopixImportLease
) {
	const { instrument, bars } = input;
	if (
		instrument.id !== 'jquants:TOPIX' ||
		instrument.provider !== 'jquants' ||
		instrument.market !== 'JP' ||
		instrument.symbol !== 'TOPIX' ||
		instrument.asset !== 'index' ||
		instrument.currency !== 'JPY' ||
		instrument.mic !== 'XTKS' ||
		instrument.timezone !== 'Asia/Tokyo' ||
		bars.some(
			({ basis, volume, adjustedClose }) =>
				basis !== 'raw' || volume !== null || adjustedClose !== null
		) ||
		typeof lease.runId !== 'string' ||
		!lease.runId ||
		typeof lease.leaseToken !== 'string' ||
		!lease.leaseToken ||
		!Number.isSafeInteger(lease.ordinal) ||
		lease.ordinal < 0 ||
		id !== `topix-v1-${lease.runId}-${lease.ordinal}`
	)
		throw new MarketTopixImportLeaseError();
}

function identityKey({ session, revision }: RevisionIdentity): string {
	return `${session}:${revision}`;
}

function serializeIdentities(bars: readonly RevisionIdentity[]): string {
	return JSON.stringify(bars.map(({ session, revision }) => [session, revision]));
}

function serializeObservations(bars: readonly Bar[]): string {
	return JSON.stringify(
		bars.map(({ session, revision, availableAt }) => [
			session,
			revision,
			availableAt,
			new Date(availableAt).toISOString()
		])
	);
}

function prices({
	session,
	open,
	high,
	low,
	close,
	volume,
	volumeBasis,
	adjustedClose,
	adjustment,
	basis,
	revision
}: Bar): Omit<Bar, 'availableAt'> {
	return {
		session,
		open,
		high,
		low,
		close,
		volume,
		volumeBasis,
		adjustedClose,
		adjustment,
		basis,
		revision
	};
}

export class MarketImportStore {
	readonly db: D1Database;
	readonly bucket: MarketBucket;

	constructor(db: D1Database, bucket: MarketBucket) {
		this.db = db;
		this.bucket = bucket;
	}

	async save(
		input: MarketImport,
		{ id, topixLease }: { id?: string; topixLease?: MarketTopixImportLease } = {}
	): Promise<MarketImportSummary> {
		const observedAt = validateImport(input);
		if (topixLease) validateTopixAuthorization(input, id, topixLease);
		if (id === undefined) return this.insert(input, crypto.randomUUID(), observedAt);
		if (!id) throw new Error('Invalid market import ID');
		const previous = await this.findReplay(id, input);
		if (previous) return previous;
		try {
			return await this.insert(input, id, observedAt, topixLease);
		} catch (error) {
			// A conflicting ID aborts the D1 batch before any of its changes become visible.
			const committed = await this.findReplay(id, input);
			if (committed) return committed;
			throw error;
		}
	}

	async getImport(id: string): Promise<MarketImportSummary | null> {
		const row = await this.db
			.prepare('SELECT * FROM market_import_jobs WHERE id = ?')
			.bind(id)
			.first<JobRow>();
		return row ? summarize(row) : null;
	}

	private async findReplay(id: string, input: MarketImport): Promise<MarketImportSummary | null> {
		const job = await this.getImport(id);
		if (
			job &&
			(job.instrument.id !== input.instrument.id || job.from !== input.from || job.to !== input.to)
		) {
			throw new Error('Market import ID identifies a different instrument or date range');
		}
		return job;
	}

	private async insert(
		input: MarketImport,
		id: string,
		observedAt: string,
		topixLease?: MarketTopixImportLease
	): Promise<MarketImportSummary> {
		const { instrument, bars, from, to, requests } = input;
		const instrumentJson = JSON.stringify(instrument);
		const fenceBindings = topixLease
			? [topixLease.runId, topixLease.leaseToken, topixLease.ordinal, id, from, to]
			: [];
		const novel = await this.novelBars(instrument.id, bars);
		const artifactKey = novel.length ? await this.stage(instrument.id, novel) : null;
		// A native TOPIX upsert changes one instrument row only if D1 admits the lease.
		// The next statement reads that count in the same transaction. A competing receipt
		// causes a uniqueness error before any revisions can be added to the winner.
		const results = await this.db.batch<JobRow>([
			this.db
				.prepare(
					`
					INSERT INTO market_instruments (instrument_id, provider, market, symbol, instrument_json, observed_at)
					SELECT ?, ?, ?, ?, ?, ? WHERE ${topixLease ? topixImportFence : 'true'}
						ON CONFLICT (instrument_id) DO UPDATE SET
							symbol = CASE WHEN excluded.observed_at >= market_instruments.observed_at
								THEN excluded.symbol ELSE market_instruments.symbol END,
							instrument_json = CASE WHEN excluded.observed_at >= market_instruments.observed_at
								THEN excluded.instrument_json ELSE market_instruments.instrument_json END,
							observed_at = max(excluded.observed_at, market_instruments.observed_at)
						${topixLease ? '' : 'WHERE excluded.observed_at >= market_instruments.observed_at'}
				`
				)
				.bind(
					instrument.id,
					instrument.provider,
					instrument.market,
					instrument.symbol,
					instrumentJson,
					observedAt,
					...fenceBindings
				),
			this.db
				.prepare(
					`
					INSERT INTO market_import_jobs (
						id, instrument_id, instrument_json, from_session, to_session,
						request_count, observed_at, received, artifact_key
					)
						SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
						${topixLease ? 'WHERE changes() = 1 OR EXISTS (SELECT 1 FROM market_import_jobs WHERE id = ?1)' : ''}
				`
				)
				.bind(
					id,
					instrument.id,
					instrumentJson,
					from,
					to,
					requests,
					observedAt,
					bars.length,
					artifactKey
				),
			this.db
				.prepare(
					`
					INSERT INTO market_bar_revisions (
						instrument_id, session, revision, import_id, bar_offset, first_available_at
					)
					SELECT job.instrument_id, json_extract(response.value, '$[0]'),
							json_extract(response.value, '$[1]'), job.id, response.key,
							json_extract(response.value, '$[2]')
						FROM market_import_jobs AS job CROSS JOIN json_each(?) AS response
						WHERE job.id = ?
					ON CONFLICT (instrument_id, session, revision) DO NOTHING
				`
				)
				.bind(serializeObservations(novel), id),
			this.db
				.prepare(
					`
					INSERT INTO market_bar_observations (
						instrument_id, session, revision, job_order, response_offset, available_at
					)
					SELECT job.instrument_id, json_extract(response.value, '$[0]'),
						json_extract(response.value, '$[1]'), job.job_order, response.key,
						json_extract(response.value, '$[3]')
					FROM market_import_jobs AS job CROSS JOIN json_each(?) AS response
					WHERE job.id = ?
					ON CONFLICT (instrument_id, session, job_order, revision) DO NOTHING
					`
				)
				.bind(serializeObservations(bars), id),
			this.db
				.prepare(
					`
					UPDATE market_import_jobs
					SET stored = (SELECT COUNT(*) FROM market_bar_revisions WHERE import_id = ?)
					WHERE id = ?
					RETURNING id, instrument_json, from_session, to_session, request_count, observed_at, received, stored
				`
				)
				.bind(id, id)
		]);
		const row = results.at(-1)?.results[0];
		if (topixLease && !row && results.every(({ success }) => success))
			throw new MarketTopixImportLeaseError();
		if (!row || results.some(({ success }) => !success))
			throw new Error('Market import did not commit');
		return summarize(row);
	}

	async listImports(limit = 20): Promise<MarketImportSummary[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM market_import_jobs ORDER BY job_order DESC LIMIT ?')
			.bind(boundLimit(limit, 20, 100))
			.all<JobRow>();
		return results.map(summarize);
	}

	async listLatestImports(): Promise<MarketImportSummary[]> {
		const { results } = await this.db
			.prepare(
				`
				WITH ranked AS (
					SELECT id, instrument_json, from_session, to_session, request_count, observed_at, received, stored,
						job_order, ROW_NUMBER() OVER (
							PARTITION BY instrument_id ORDER BY observed_at DESC, job_order DESC
						) AS position
					FROM market_import_jobs
					WHERE received > 0
				)
				SELECT * FROM ranked WHERE position = 1
				ORDER BY observed_at DESC, job_order DESC
			`
			)
			.all<JobRow>();
		return results.map(summarize);
	}

	async listInstruments(options?: {
		query?: string;
		limit?: number;
		offset?: number;
	}): Promise<Instrument[]> {
		const offset = options?.offset ?? 0;
		const { results } = await this.db
			.prepare(
				`
				WITH last_scan AS (
					SELECT id FROM market_jquants_completed_scans ORDER BY session_date DESC LIMIT 1
				), instruments AS (
					SELECT instrument_id, market, symbol, instrument_json, observed_at
					FROM market_instruments AS instrument
					WHERE EXISTS (SELECT 1 FROM market_bar_revisions WHERE instrument_id = instrument.instrument_id)
					UNION ALL
					SELECT 'jquants:' || observation.code, 'JP', observation.code, observation.instrument_json,
						observation.observed_at
					FROM last_scan JOIN market_jquants_symbol_observations AS observation ON observation.job_id = last_scan.id
				), ranked AS (
					SELECT *, row_number() OVER (
						PARTITION BY instrument_id ORDER BY observed_at DESC, instrument_json DESC
					) AS position FROM instruments
				)
				SELECT instrument_json FROM ranked WHERE position = 1
					AND (?1 = '' OR instr(lower(symbol), ?1) > 0
						OR instr(lower(json_extract(instrument_json, '$.name')), ?1) > 0
						OR instr(lower(json_extract(instrument_json, '$.localizedNames.ja')), ?1) > 0
						OR instr(lower(json_extract(instrument_json, '$.localizedNames.en')), ?1) > 0)
				ORDER BY market, symbol, instrument_id
				LIMIT ?2 OFFSET ?3
			`
			)
			.bind(
				options?.query?.trim().slice(0, 100).toLowerCase() ?? '',
				options?.limit === undefined ? -1 : boundLimit(options.limit, 50, 101),
				Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
			)
			.all<InstrumentRow>();
		return results.map(parseInstrument);
	}

	async getInstrument(id: string): Promise<Instrument | null> {
		const row = await this.db
			.prepare(
				`
				SELECT instrument_json, observed_at FROM market_instruments
				WHERE instrument_id = ?1 AND EXISTS (
					SELECT 1 FROM market_bar_revisions WHERE instrument_id = ?1
				)
				UNION ALL
				SELECT instrument_json, observed_at FROM market_jquants_symbol_observations
				WHERE substr(?1, 1, 8) = 'jquants:' AND code = substr(?1, 9)
				ORDER BY observed_at DESC, instrument_json DESC LIMIT 1
			`
			)
			.bind(id)
			.first<InstrumentRow>();
		return row ? parseInstrument(row) : null;
	}

	/** Returns the 120 newest months with stored revisions. */
	async listHistoryMonths(instrumentId: string): Promise<string[]> {
		const { results } = await this.db
			.prepare(
				`
				WITH RECURSIVE months(month, position) AS (
					SELECT substr(MAX(session), 1, 7), 1
					FROM market_bar_revisions WHERE instrument_id = ?1
					UNION ALL
					SELECT (
						SELECT substr(MAX(session), 1, 7) FROM market_bar_revisions
						WHERE instrument_id = ?1 AND session < months.month
					), position + 1
					FROM months WHERE month IS NOT NULL AND position < ?2
				)
				SELECT month FROM months WHERE month IS NOT NULL
				UNION
				SELECT substr(session, 1, 7) FROM market_jquants_symbol_observations
				WHERE substr(?1, 1, 8) = 'jquants:' AND code = substr(?1, 9)
				ORDER BY month DESC LIMIT ?2
				`
			)
			.bind(instrumentId, maxListedHistoryMonths)
			.all<{ month: string }>();
		return results.map(({ month }) => month);
	}

	async compactMonth(instrumentId: string, month: string): Promise<MarketHistoryCompaction> {
		if (!monthPattern.test(month)) throw new Error('Invalid market history month');
		const { results: rows } = await this.db
			.prepare(
				`
				WITH sources AS (
					SELECT bar.session, bar.revision, job.artifact_key, bar.bar_offset, NULL AS part_json, 0 AS priority
					FROM market_bar_revisions AS bar JOIN market_import_jobs AS job ON job.id = bar.import_id
					WHERE bar.instrument_id = ?1 AND bar.session BETWEEN ?2 AND ?3
					UNION ALL
					SELECT session, revision, artifact_key, bar_offset, part_json, 1
					FROM market_jquants_symbol_observations
					WHERE substr(?1, 1, 8) = 'jquants:' AND code = substr(?1, 9) AND session BETWEEN ?2 AND ?3
				), ranked AS (
					SELECT *, row_number() OVER (PARTITION BY session, revision ORDER BY priority) AS position
					FROM sources
				)
				SELECT ranked.session, ranked.revision,
					coalesce(archive.artifact_key, ranked.artifact_key) AS artifact_key,
					coalesce(archive.bar_offset, ranked.bar_offset) AS bar_offset,
					CASE WHEN archive.artifact_key IS NULL THEN ranked.part_json END AS part_json
				FROM ranked
				LEFT JOIN market_history_archives AS archive ON archive.instrument_id = ?1
					AND archive.session = ranked.session AND archive.revision = ranked.revision
				WHERE position = 1 ORDER BY ranked.session, ranked.revision LIMIT ?4
				`
			)
			.bind(instrumentId, `${month}-01`, `${month}-31`, maxArchiveRevisions + 1)
			.all<ArtifactPointer>();
		const keys = new Set(rows.map(({ artifact_key }) => artifact_key));
		const summary = { instrumentId, month, revisions: rows.length, sourceArtifacts: keys.size };
		if (rows.length > maxArchiveRevisions || keys.size > maxArchiveSourceArtifacts) {
			return { ...summary, status: 'limited' };
		}
		if (keys.size < 2) return { ...summary, status: 'unchanged' };

		const artifacts = await this.loadArtifacts(instrumentId, rows);
		const bars = rows.map((row) => indexedBar(artifacts, row));
		const artifactKey = await this.stageArtifact({ instrumentId, bars });
		// Month snapshots only grow. A slower attempt can never replace pointers to a newer snapshot.
		const result = await this.db
			.prepare(
				`
				INSERT INTO market_history_archives (
					instrument_id, session, revision, artifact_key, bar_offset, revision_count
				)
				SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?, key, ?
				FROM json_each(?) WHERE true
				ON CONFLICT (instrument_id, session, revision) DO UPDATE SET
					artifact_key = excluded.artifact_key,
					bar_offset = excluded.bar_offset,
					revision_count = excluded.revision_count
				WHERE excluded.revision_count > market_history_archives.revision_count
				`
			)
			.bind(instrumentId, artifactKey, rows.length, serializeIdentities(rows))
			.run();
		if (!result.success) throw new Error('Market history compaction did not commit');
		return { ...summary, status: result.meta.changes > 0 ? 'compacted' : 'unchanged' };
	}

	async history(
		id: string,
		limit = 400,
		range?: { from: string; to: string }
	): Promise<ImportedMarketHistory | null> {
		return this.readHistory(id, limit, range);
	}

	async historyAt(
		id: string,
		sessions: readonly MarketObservationWindow[],
		asOf: string
	): Promise<ImportedMarketHistory | null> {
		const from = sessions[0]?.session;
		const to = sessions.at(-1)?.session;
		if (!from || !to) return null;
		return this.readHistory(id, sessions.length, { from, to }, { sessions, asOf });
	}

	async historicalHistoryAt(
		id: string,
		sessions: readonly MarketObservationWindow[],
		asOf: string
	): Promise<ImportedMarketHistory | null> {
		if (!historicalInstrumentPattern.test(id) || sessions.length === 0) return null;
		const cutoff = historicalTimestamp(asOf);
		const windows = sessions.map(({ session, notBefore, notAfter }, index) => {
			if (!isProviderSession(session) || (index > 0 && session <= sessions[index - 1].session))
				throw new RangeError('Historical price selection requires ascending trading dates');
			return {
				session,
				notBefore: historicalTimestamp(notBefore, true),
				notAfter: notAfter === undefined ? undefined : historicalTimestamp(notAfter)
			};
		});
		const range = { from: windows[0].session, to: windows[windows.length - 1].session };
		return this.readHistory(id, windows.length, range, {
			sessions: windows,
			asOf: cutoff,
			verified: true
		});
	}

	private async readHistory(
		id: string,
		limit: number,
		range?: { from: string; to: string },
		selection?: HistorySelection
	): Promise<ImportedMarketHistory | null> {
		const windows = selection?.sessions.map(({ session, notBefore, notAfter }) => [
			session,
			notBefore,
			notAfter ?? null
		]);
		const verified = selection?.verified === true;
		const manualVisibility = verified
			? 'max(observation.available_at, observation_job.observed_at, capture.witnessed_at)'
			: 'max(observation.available_at, observation_job.observed_at)';
		const scheduledVisibility = verified
			? 'max(observation.visible_at, capture.witnessed_at)'
			: 'observation.visible_at';
		const { results: latest } = await this.db
			.prepare(
				`
				WITH windows AS (
					SELECT json_extract(value, '$[0]') AS session, json_extract(value, '$[1]') AS not_before,
						json_extract(value, '$[2]') AS not_after
					FROM json_each(?1)
				), observations AS (
					SELECT observation.session, observation.revision, observation.available_at,
						${manualVisibility} AS visible_at,
						observation_job.instrument_json, artifact_job.artifact_key, bar.bar_offset,
						bar.first_available_at, NULL AS part_json, observation.job_order, observation.response_offset
						${verified ? ', NULL AS witness_hash, NULL AS witnessed_at' : ''}
					FROM market_bar_observations AS observation
					JOIN market_import_jobs AS observation_job ON observation_job.job_order = observation.job_order
					JOIN market_bar_revisions AS bar ON bar.instrument_id = observation.instrument_id
						AND bar.session = observation.session AND bar.revision = observation.revision
					JOIN market_import_jobs AS artifact_job ON artifact_job.id = bar.import_id
					${verified ? 'JOIN market_import_capture_witnesses AS capture ON capture.import_id = observation_job.id' : ''}
					WHERE observation.instrument_id = ?2 AND observation.session BETWEEN ?3 AND ?4
					${verified ? "AND json_extract(observation_job.instrument_json, '$.market') = 'JP' AND json_extract(observation_job.instrument_json, '$.provider') = 'jquants'" : ''}
					UNION ALL
					SELECT observation.session, observation.revision, observation.observed_at, ${scheduledVisibility},
						observation.instrument_json, observation.artifact_key, observation.bar_offset,
						observation.visible_at, observation.part_json, 0, 0
						${verified ? ', capture.pages_sha256, capture.witnessed_at' : ''}
					FROM market_jquants_symbol_observations AS observation
					${verified ? 'JOIN market_jquants_capture_witnesses AS capture ON capture.job_id = observation.job_id' : ''}
					WHERE substr(?2, 1, 8) = 'jquants:' AND observation.code = substr(?2, 9)
						AND observation.session BETWEEN ?3 AND ?4
				), ranked AS (
					SELECT observation.*,
						min(observation.first_available_at) OVER (
							PARTITION BY observation.session, observation.revision
						) AS first_seen,
						ROW_NUMBER() OVER (
							PARTITION BY observation.session
							ORDER BY observation.available_at DESC, observation.job_order DESC, observation.response_offset DESC
						) AS position
					FROM observations AS observation
					LEFT JOIN windows ON windows.session = observation.session
					WHERE ?5 IS NULL OR (
						observation.available_at >= windows.not_before AND observation.visible_at <= ?5
						AND (windows.not_after IS NULL OR observation.visible_at <= windows.not_after)
					)
				), selected AS (
					SELECT *, COUNT(*) OVER () AS total_sessions
					FROM ranked
					WHERE position = 1
					ORDER BY session DESC LIMIT ?6
				)
				SELECT selected.session, selected.revision, selected.total_sessions,
					CASE WHEN ?5 IS NOT NULL OR selected.part_json IS NOT NULL THEN selected.visible_at
						ELSE selected.available_at END AS available_at,
					coalesce(archive.bar_offset, selected.bar_offset) AS bar_offset,
					selected.first_seen AS first_available_at,
					coalesce(archive.artifact_key, selected.artifact_key) AS artifact_key,
					CASE WHEN archive.artifact_key IS NULL THEN selected.part_json END AS part_json,
					selected.instrument_json
					${verified ? ', selected.part_json AS source_part_json, selected.witness_hash, selected.witnessed_at' : ''}
				FROM selected
				LEFT JOIN market_history_archives AS archive ON archive.instrument_id = ?2
					AND archive.session = selected.session AND archive.revision = selected.revision
				ORDER BY selected.session DESC
			`
			)
			.bind(
				JSON.stringify(windows ?? []),
				id,
				range?.from ?? '0000-01-01',
				range?.to ?? '9999-12-31',
				selection?.asOf ?? null,
				boundLimit(limit, 400, 1000)
			)
			.all<HistoryRow>();
		const newest = latest[0];
		if (!newest) return null;

		const keys = new Set<string>();
		const rows: HistoryRow[] = [];
		let lastObservedAt = newest.available_at;
		for (const row of latest) {
			if (!keys.has(row.artifact_key) && keys.size >= maxHistoryArtifacts) break;
			keys.add(row.artifact_key);
			rows.push(row);
			if (row.available_at > lastObservedAt) lastObservedAt = row.available_at;
		}
		if (verified) await this.verifyScheduledCaptures(rows);

		const [artifacts, instrument] = await Promise.all([
			this.loadArtifacts(id, rows),
			selection ? parseInstrument(newest) : this.getInstrument(id)
		]);
		const bars = rows.reverse().map((row) => {
			const bar = indexedBar(artifacts, row);
			return { ...bar, availableAt: selection ? row.available_at : row.first_available_at };
		});
		return {
			instrument: instrument ?? parseInstrument(newest),
			bars,
			totalSessions: newest.total_sessions,
			limited: bars.length < newest.total_sessions,
			lastObservedAt
		};
	}

	private async verifyScheduledCaptures(rows: readonly HistoryRow[]) {
		const captures: ScheduledCapture[] = [];
		for (const row of rows) {
			if (!row.source_part_json) continue;
			if (!row.witness_hash || !row.witnessed_at)
				throw new Error('Missing J-Quants capture witness');
			captures.push({
				hash: row.witness_hash,
				at: row.witnessed_at,
				part: JSON.parse(row.source_part_json) as JQuantsPagePart
			});
		}

		// Proof reads are bounded separately from price artifacts because an archive can contain
		// a month of revisions from individual captures. Match the original selected page as well
		// as the current vector to detect a restore between the two D1 reads.
		for (let offset = 0; offset < captures.length; offset += witnessReadsPerBatch) {
			const group = captures.slice(offset, offset + witnessReadsPerBatch);
			const { results } = await this.db
				.prepare(
					`SELECT selected.key AS position, witness.pages_json AS pagesJson
					FROM json_each(?1) AS selected
					JOIN market_jquants_capture_witnesses AS witness ON witness.job_id = json_extract(selected.value, '$[0]')
						AND witness.pages_sha256 = json_extract(selected.value, '$[1]')
						AND witness.witnessed_at = json_extract(selected.value, '$[2]')
					JOIN market_jquants_completed_scans AS scan ON scan.id = witness.job_id
						AND scan.completed_at <= witness.witnessed_at
					WHERE length(CAST(witness.pages_json AS BLOB)) <= 524288 AND witness.pages_json = (
						SELECT json_group_array(json_object(
							'phase', page.phase, 'ordinal', page.ordinal, 'cursor', page.input_cursor,
							'nextCursor', page.next_cursor, 'observedAt', page.observed_at, 'rowCount', page.row_count,
							'skippedCount', page.skipped_count, 'artifactKey', page.artifact_key,
							'artifactHash', page.artifact_sha256
						) ORDER BY page.phase, page.ordinal)
						FROM market_jquants_pages AS page WHERE page.job_id = witness.job_id
							AND page.session_date = scan.session_date AND page.observed_at <= witness.witnessed_at
					)`
				)
				.bind(JSON.stringify(group.map(({ part, hash, at }) => [part.jobId, hash, at])))
				.all<{ position: number; pagesJson: string }>();
			if (results.length !== group.length)
				throw new Error('J-Quants capture witness does not match');
			await Promise.all(
				results.map(async ({ position, pagesJson }) => {
					const { part, hash } = group[position];
					const digest = await sha256(new TextEncoder().encode(pagesJson));
					const selectedPage = capturePage(part);
					if (
						digest !== hash ||
						!(JSON.parse(pagesJson) as unknown[]).some(
							(page) => JSON.stringify(page) === selectedPage
						)
					)
						throw new Error('J-Quants capture witness does not match');
				})
			);
		}
	}

	private async novelBars(id: string, bars: readonly Bar[]): Promise<Bar[]> {
		if (!bars.length) return [];
		const { results } = await this.db
			.prepare(
				`
				SELECT revision.session, revision.revision
				FROM json_each(?) AS candidate
				JOIN market_bar_revisions AS revision
					ON revision.instrument_id = ?
					AND revision.session = json_extract(candidate.value, '$[0]')
					AND revision.revision = json_extract(candidate.value, '$[1]')
			`
			)
			.bind(serializeIdentities(bars), id)
			.all<RevisionIdentity>();
		const seen = new Set(results.map(identityKey));
		return bars.filter((bar) => {
			const key = identityKey(bar);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}

	private async stage(instrumentId: string, bars: Bar[]): Promise<string> {
		return this.stageArtifact({ instrumentId, bars: bars.map(prices) });
	}

	private async stageArtifact(artifact: ImportArtifact): Promise<string> {
		const bytes = new TextEncoder().encode(JSON.stringify(artifact));
		const key = `${artifactPrefix}${await sha256(bytes)}.json`;
		await this.bucket.put(key, bytes, {
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'application/json' }
		});
		return key;
	}

	private async loadArtifacts(instrumentId: string, rows: readonly ArtifactPointer[]) {
		const artifacts = new Map<string, ImportArtifact>();
		const pointers = [...new Map(rows.map((row) => [row.artifact_key, row])).values()];
		const jquants = new MarketJQuantsPageStore(this.db, this.bucket);
		for (let offset = 0; offset < pointers.length; offset += simultaneousArtifactReads) {
			const group = pointers.slice(offset, offset + simultaneousArtifactReads);
			await Promise.all(
				group.map(async (row) => {
					const key = row.artifact_key;
					if (!row.part_json) {
						artifacts.set(key, await this.loadArtifact(instrumentId, key));
						return;
					}
					const part = JSON.parse(row.part_json) as JQuantsPagePart;
					if (part.key !== key) throw new Error('Mismatched J-Quants artifact pointer');
					const page = await jquants.readPart(part);
					const item = page.phase === 'prices' ? page.items[row.bar_offset] : undefined;
					if (!item || `jquants:${item.code}` !== instrumentId) {
						throw new Error('J-Quants price page does not match its index');
					}
					const bars: ImportArtifact['bars'] = [];
					bars[row.bar_offset] = prices(item.bar);
					artifacts.set(key, { instrumentId, bars });
				})
			);
		}
		return artifacts;
	}

	private async loadArtifact(instrumentId: string, key: string): Promise<ImportArtifact> {
		const hash = key.startsWith(artifactPrefix)
			? /^([a-f0-9]{64})\.json$/.exec(key.slice(artifactPrefix.length))?.[1]
			: null;
		if (!hash) throw new Error('Invalid market artifact key');
		const object = await this.bucket.get(key);
		if (!object) throw new Error('Market artifact not found');
		const bytes = new Uint8Array(await object.arrayBuffer());
		if ((await sha256(bytes)) !== hash) throw new Error('Market artifact is corrupted');
		const artifact = JSON.parse(new TextDecoder().decode(bytes)) as ImportArtifact;
		if (artifact.instrumentId !== instrumentId || !Array.isArray(artifact.bars)) {
			throw new Error('Invalid market artifact');
		}
		return artifact;
	}
}
