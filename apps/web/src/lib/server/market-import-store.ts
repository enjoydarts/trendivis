import type { Bar, Instrument } from '@trendivis/contracts';
import { sha256 } from './v03/artifacts.ts';

const artifactPrefix = 'market-data/v1/';
const maxImportBars = 366;
const maxHistoryArtifacts = 20;
const maxArchiveRevisions = 366;
const maxArchiveSourceArtifacts = 32;
const maxListedHistoryMonths = 120;
const simultaneousArtifactReads = 5;
const sessionPattern = /^\d{4}-\d{2}-\d{2}$/;
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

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
}

interface HistorySelection {
	sessions: readonly MarketObservationWindow[];
	asOf: string;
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
type ArtifactPointer = RevisionIdentity & { artifact_key: string; bar_offset: number };
type HistoryRow = InstrumentRow &
	ArtifactPointer & {
		total_sessions: number;
		available_at: string;
		first_available_at: string;
	};
type ImportArtifact = { instrumentId: string; bars: Omit<Bar, 'availableAt'>[] };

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

export class MarketImportStore {
	readonly db: D1Database;
	readonly bucket: MarketBucket;

	constructor(db: D1Database, bucket: MarketBucket) {
		this.db = db;
		this.bucket = bucket;
	}

	async save(input: MarketImport, { id }: { id?: string } = {}): Promise<MarketImportSummary> {
		const observedAt = validateImport(input);
		if (id === undefined) return this.insert(input, crypto.randomUUID(), observedAt);
		if (!id) throw new Error('Invalid market import ID');
		const previous = await this.findReplay(id, input);
		if (previous) return previous;
		try {
			return await this.insert(input, id, observedAt);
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
		observedAt: string
	): Promise<MarketImportSummary> {
		const { instrument, bars, from, to, requests } = input;
		const instrumentJson = JSON.stringify(instrument);
		const novel = await this.novelBars(instrument.id, bars);
		const artifactKey = novel.length ? await this.stage(instrument.id, novel) : null;
		const results = await this.db.batch<JobRow>([
			this.db
				.prepare(
					`
					INSERT INTO market_instruments (instrument_id, provider, market, symbol, instrument_json, observed_at)
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT (instrument_id) DO UPDATE SET
						symbol = excluded.symbol,
						instrument_json = excluded.instrument_json,
						observed_at = excluded.observed_at
					WHERE excluded.observed_at >= market_instruments.observed_at
				`
				)
				.bind(
					instrument.id,
					instrument.provider,
					instrument.market,
					instrument.symbol,
					instrumentJson,
					observedAt
				),
			this.db
				.prepare(
					`
					INSERT INTO market_import_jobs (
						id, instrument_id, instrument_json, from_session, to_session,
						request_count, observed_at, received, artifact_key
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
					SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?, key,
						json_extract(value, '$[2]')
					FROM json_each(?) WHERE true
					ON CONFLICT (instrument_id, session, revision) DO NOTHING
				`
				)
				.bind(instrument.id, id, serializeObservations(novel)),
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

	async listInstruments(): Promise<Instrument[]> {
		const { results } = await this.db
			.prepare(
				`
				SELECT instrument_json FROM market_instruments AS instrument
				WHERE EXISTS (SELECT 1 FROM market_bar_revisions WHERE instrument_id = instrument.instrument_id)
				ORDER BY market, symbol, instrument_id
			`
			)
			.all<InstrumentRow>();
		return results.map(parseInstrument);
	}

	async getInstrument(id: string): Promise<Instrument | null> {
		const row = await this.db
			.prepare(
				`
				SELECT instrument_json FROM market_instruments
				WHERE instrument_id = ? AND EXISTS (
					SELECT 1 FROM market_bar_revisions WHERE instrument_id = market_instruments.instrument_id
				)
			`
			)
			.bind(id)
			.first<InstrumentRow>();
		return row ? parseInstrument(row) : null;
	}

	/** Returns the 120 newest months with stored revisions, using the session index for each month. */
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
				SELECT month FROM months WHERE month IS NOT NULL ORDER BY position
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
				SELECT bar.session, bar.revision,
					coalesce(archive.artifact_key, job.artifact_key) AS artifact_key,
					coalesce(archive.bar_offset, bar.bar_offset) AS bar_offset
				FROM market_bar_revisions AS bar
				JOIN market_import_jobs AS job ON job.id = bar.import_id
				LEFT JOIN market_history_archives AS archive ON archive.instrument_id = bar.instrument_id
					AND archive.session = bar.session AND archive.revision = bar.revision
				WHERE bar.instrument_id = ? AND bar.session BETWEEN ? AND ?
				ORDER BY bar.session, bar.revision LIMIT ?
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

		const artifacts = await this.loadArtifacts(instrumentId, keys);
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

	private async readHistory(
		id: string,
		limit: number,
		range?: { from: string; to: string },
		selection?: HistorySelection
	): Promise<ImportedMarketHistory | null> {
		const windows = selection?.sessions.map(({ session, notBefore }) => [session, notBefore]);
		const { results: latest } = await this.db
			.prepare(
				`
				WITH windows AS (
					SELECT json_extract(value, '$[0]') AS session, json_extract(value, '$[1]') AS not_before
					FROM json_each(?)
				), ranked AS (
					SELECT observation.instrument_id, observation.session, observation.revision,
						observation.available_at, observation_job.observed_at, observation_job.instrument_json,
						ROW_NUMBER() OVER (
							PARTITION BY observation.session
							ORDER BY observation.available_at DESC, observation.job_order DESC, observation.response_offset DESC
						) AS position
					FROM market_bar_observations AS observation
					JOIN market_import_jobs AS observation_job ON observation_job.job_order = observation.job_order
					LEFT JOIN windows ON windows.session = observation.session
					WHERE observation.instrument_id = ?
						AND observation.session BETWEEN ? AND ?
						AND (? IS NULL OR (
							observation.available_at BETWEEN windows.not_before AND ? AND observation_job.observed_at <= ?
						))
				), selected AS (
					SELECT *, COUNT(*) OVER () AS total_sessions
					FROM ranked
					WHERE position = 1
					ORDER BY session DESC LIMIT ?
				)
				SELECT selected.session, selected.revision, selected.total_sessions,
					CASE WHEN ? THEN max(selected.available_at, selected.observed_at) ELSE selected.available_at END AS available_at,
					coalesce(archive.bar_offset, bar.bar_offset) AS bar_offset, bar.first_available_at,
					coalesce(archive.artifact_key, artifact_job.artifact_key) AS artifact_key,
					CASE WHEN ? THEN selected.instrument_json ELSE instrument.instrument_json END AS instrument_json
				FROM selected
				JOIN market_bar_revisions AS bar ON bar.instrument_id = selected.instrument_id
					AND bar.session = selected.session AND bar.revision = selected.revision
				JOIN market_import_jobs AS artifact_job ON artifact_job.id = bar.import_id
				LEFT JOIN market_history_archives AS archive ON archive.instrument_id = bar.instrument_id
					AND archive.session = bar.session AND archive.revision = bar.revision
				JOIN market_instruments AS instrument ON instrument.instrument_id = selected.instrument_id
				ORDER BY selected.session DESC
			`
			)
			.bind(
				JSON.stringify(windows ?? []),
				id,
				range?.from ?? '0000-01-01',
				range?.to ?? '9999-12-31',
				selection?.asOf ?? null,
				selection?.asOf ?? null,
				selection?.asOf ?? null,
				boundLimit(limit, 400, 1000),
				selection ? 1 : 0,
				selection ? 1 : 0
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

		const artifacts = await this.loadArtifacts(id, keys);
		const bars = rows.reverse().map((row) => {
			const bar = indexedBar(artifacts, row);
			return { ...bar, availableAt: selection ? row.available_at : row.first_available_at };
		});
		return {
			instrument: parseInstrument(newest),
			bars,
			totalSessions: newest.total_sessions,
			limited: bars.length < newest.total_sessions,
			lastObservedAt
		};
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
		const prices = bars.map(
			({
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
			}) => ({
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
			})
		);
		return this.stageArtifact({ instrumentId, bars: prices });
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

	private async loadArtifacts(instrumentId: string, keys: Set<string>) {
		const artifacts = new Map<string, ImportArtifact>();
		const orderedKeys = [...keys];
		for (let offset = 0; offset < orderedKeys.length; offset += simultaneousArtifactReads) {
			const group = orderedKeys.slice(offset, offset + simultaneousArtifactReads);
			await Promise.all(
				group.map(async (key) => artifacts.set(key, await this.loadArtifact(instrumentId, key)))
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
