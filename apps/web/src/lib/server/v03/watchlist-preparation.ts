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

export const privateWatchlistLimit = 5;
const topixId = 'jquants:TOPIX';
const idPattern = /^[a-f0-9]{64}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const membershipSql = `SELECT symbol FROM market_watchlist
	WHERE provider = 'jquants' AND enabled = 1 AND symbol <> 'TOPIX'
	ORDER BY symbol LIMIT ${privateWatchlistLimit + 1}`;
const scheduledPreparationLease = `EXISTS (
	SELECT 1 FROM private_watchlist_schedule AS schedule
	JOIN market_jquants_completed_scans AS scan ON scan.id = schedule.scan_id AND scan.session_date = schedule.session_date
	WHERE schedule.scan_id = ?1 AND schedule.lease_token = ?2 AND schedule.available_at > ?3
		AND schedule.session_date = ?4 AND schedule.status = 'waiting' AND schedule.preparation_id IS NULL
		AND scan.completed_at <= ?5
) AND (SELECT json_group_array('jquants:' || symbol) FROM (${membershipSql})) = ?6`;

type PartStatus = 'pending' | 'active' | 'ready' | 'excluded';
type PreparationErrorCode = 'invalid_session' | 'watchlist_empty' | 'watchlist_limit';
type MarketHistory = Pick<MarketImportStore, 'getInstrument' | 'historyAt'>;

interface PreparationOptions {
	history?: MarketHistory;
	now?: () => number;
	leaseMs?: number;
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

interface PreparedBenchmark {
	instrument: Instrument;
	input: MarketAnalysisInput;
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
	reason: string | null;
}

interface PreparationRow extends PartRow {
	preparation_id: string;
	session_date: string;
	input_cutoff_at: string;
	run_key: string | null;
}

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

export class PrivateWatchlistPreparationStore {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly history: MarketHistory;
	private readonly now: () => number;
	private readonly leaseMs: number;

	constructor(db: D1Database, bucket: AnalysisBucket, options: PreparationOptions = {}) {
		this.db = db;
		this.bucket = bucket;
		this.history = options.history ?? new MarketImportStore(db, bucket);
		this.now = options.now ?? Date.now;
		this.leaseMs = options.leaseMs ?? 120_000;
		if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs < 1) {
			throw new Error('Invalid watchlist preparation lease');
		}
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
		const { results } = await this.db.prepare(membershipSql).all<{ symbol: string }>();
		if (results.length === 0) {
			throw new WatchlistPreparationError(
				409,
				'watchlist_empty',
				'Enable Japanese watchlist symbols first'
			);
		}
		if (results.length > privateWatchlistLimit) {
			throw new WatchlistPreparationError(
				409,
				'watchlist_limit',
				'Select a smaller Japanese watchlist'
			);
		}
		const instrumentIds = results.map(({ symbol }) => `jquants:${symbol}`);
		const frozenCutoff = new Date(cutoff).toISOString();
		const identity = [1, session, frozenCutoff, topixId, instrumentIds];
		if (scheduleId !== undefined) identity.push(scheduleId);
		const id = await sha256(new TextEncoder().encode(JSON.stringify(identity)));
		return { id, asOf: frozenCutoff, instrumentIds };
	}

	async create(session: string, asOf: string): Promise<WatchlistPreparation> {
		const { id, asOf: frozenCutoff, instrumentIds } = await this.selectMembership(session, asOf);
		await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparations (id, session_date, input_cutoff_at)
				VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING`
				)
				.bind(id, session, frozenCutoff),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparation_parts (preparation_id, position, instrument_id)
				SELECT ?, key, value FROM json_each(?) WHERE TRUE
				ON CONFLICT (preparation_id, position) DO NOTHING`
				)
				.bind(id, JSON.stringify([topixId, ...instrumentIds]))
		]);
		const preparation = await this.get(id);
		if (!preparation) throw new Error('Watchlist preparation was not stored');
		return preparation;
	}

	async freezeScheduled(
		lease: { id: string; token: string; session: string },
		asOf: string
	): Promise<boolean> {
		const benchmark = await this.prepareBenchmark(lease.session, asOf);
		const selection = await this.selectMembership(lease.session, asOf, lease.id);
		const { hash } = await writeArtifact(this.bucket, artifactPrefix(selection.id, 0), benchmark);
		const fence = [
			lease.id,
			lease.token,
			this.now(),
			lease.session,
			selection.asOf,
			JSON.stringify(selection.instrumentIds)
		] as const;
		const [, , attachment] = await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparations (id, session_date, input_cutoff_at)
				SELECT ?7, ?4, ?5 WHERE ${scheduledPreparationLease}
				ON CONFLICT (id) DO NOTHING`
				)
				.bind(...fence, selection.id),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_preparation_parts
				(preparation_id, position, instrument_id, status, artifact_hash)
				SELECT ?7, key, value, CASE WHEN key = 0 THEN 'ready' ELSE 'pending' END,
					CASE WHEN key = 0 THEN ?9 END FROM json_each(?8)
				WHERE ${scheduledPreparationLease}
				ON CONFLICT (preparation_id, position) DO NOTHING`
				)
				.bind(...fence, selection.id, JSON.stringify([topixId, ...selection.instrumentIds]), hash),
			this.db
				.prepare(
					`UPDATE private_watchlist_schedule SET preparation_id = ?7, status = 'preparing',
				available_at = ?3, lease_token = NULL, attempts = 0, reason = NULL
				WHERE scan_id = ?1 AND ${scheduledPreparationLease}
				RETURNING scan_id`
				)
				.bind(...fence, selection.id)
		]);
		return attachment.results.length > 0;
	}

	private async parts(id: string | null): Promise<PreparationRow[]> {
		if (id !== null && !idPattern.test(id)) return [];
		const { results } = await this.db
			.prepare(
				`SELECT part.*, parent.session_date, parent.input_cutoff_at, parent.run_key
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
			status:
				benchmark.status === 'excluded'
					? 'blocked'
					: benchmark.status === 'ready' && remaining === 0
						? 'ready'
						: 'preparing',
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

	async advance(id: string): Promise<WatchlistPreparation | null> {
		const preparation = await this.get(id);
		if (!preparation || preparation.status !== 'preparing') return preparation;
		const now = this.now();
		const token = crypto.randomUUID();
		const part = await this.db
			.prepare(
				`UPDATE private_watchlist_preparation_parts
			SET status = 'active', lease_token = ?2, lease_expires_at = ?3
			WHERE preparation_id = ?1 AND position = (
				SELECT min(position) FROM private_watchlist_preparation_parts
				WHERE preparation_id = ?1 AND status IN ('pending', 'active')
			) AND (status = 'pending' OR lease_expires_at <= ?4)
			AND NOT EXISTS (SELECT 1 FROM private_watchlist_preparation_parts
				WHERE preparation_id = ?1 AND position = 0 AND status = 'excluded')
			RETURNING position, instrument_id`
			)
			.bind(id, token, new Date(now + this.leaseMs).toISOString(), new Date(now).toISOString())
			.first<Pick<PartRow, 'position' | 'instrument_id'>>();
		if (!part) return this.get(id);

		const { session, asOf } = preparation;
		let hash: string | null = null;
		let reason: string | null = null;
		try {
			const value =
				part.position === 0
					? await this.prepareBenchmark(session, asOf)
					: await buildPrivateAnalysisManifest(this.history, part.instrument_id, session, asOf);
			({ hash } = await writeArtifact(this.bucket, artifactPrefix(id, part.position), value));
		} catch (error) {
			if (!(error instanceof PrivateAnalysisInputError)) {
				await this.closePart(id, part.position, token, 'pending', null, null);
				throw error;
			}
			reason = error.preparation?.state ?? error.code;
		}
		await this.closePart(id, part.position, token, hash ? 'ready' : 'excluded', hash, reason);
		return this.get(id);
	}

	private async closePart(
		id: string,
		position: number,
		token: string,
		status: PartStatus,
		hash: string | null,
		reason: string | null
	) {
		await this.db
			.prepare(
				`UPDATE private_watchlist_preparation_parts
			SET status = ?1, artifact_hash = ?2, reason = ?3, lease_token = NULL, lease_expires_at = NULL
			WHERE preparation_id = ?4 AND position = ?5 AND status = 'active'
				AND lease_token = ?6 AND lease_expires_at > ?7`
			)
			.bind(status, hash, reason, id, position, token, new Date(this.now()).toISOString())
			.run();
	}

	private readPart<T>(id: string, part: PartRow): Promise<T> {
		if (!part.artifact_hash || !idPattern.test(part.artifact_hash))
			throw new Error('Missing preparation part hash');
		return readArtifact(
			this.bucket,
			`${ANALYSIS_PREFIX}${artifactPrefix(id, part.position)}/${part.artifact_hash}.json.gz`
		);
	}

	async readPrepared(id: string): Promise<PreparedWatchlist | null> {
		const parts = await this.parts(id);
		const preparation = this.summarize(parts);
		if (preparation?.status !== 'ready') return null;
		const [benchmarkPart, ...stockParts] = parts;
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
