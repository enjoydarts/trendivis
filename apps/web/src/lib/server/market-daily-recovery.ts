import {
	dailyRecoveryGeneration,
	dailyRecoveryUnowned,
	dailyRecoveryQuarantined,
	MarketDailyScanStore,
	type MarketDailyScanLease,
	type MarketDailyScanMode,
	type MarketDailyScanOptions,
	type MarketDailyScanSession
} from './market-daily-scans.ts';

export interface DailyRecoveryTarget {
	jobId: string;
	generation: number;
}

export interface DailyRecoveryCursor extends DailyRecoveryTarget {
	failedAt: number;
}

export interface DailyRecoveryScope {
	mode: MarketDailyScanMode;
	provider?: MarketDailyScanSession['provider'];
}

type DailyFailureKind = 'delivery' | 'processing';

export interface DailyRecoveryFailure extends DailyRecoveryTarget {
	sessionDate: string;
	mode: MarketDailyScanMode;
	provider: MarketDailyScanSession['provider'];
	kind: DailyFailureKind;
	state: 'ready' | 'waiting' | 'replayed' | 'complete';
	failedAt: number;
}

const terminalFailure = "market_daily_scans.status IN ('partial', 'failed')";
const failureColumns =
	'market_daily_scans.id AS jobId, session_date AS sessionDate, provider, mode';

export class MarketDailyRecoveryStore {
	private readonly db: D1Database;
	private readonly now: () => number;
	private readonly scans: MarketDailyScanStore;

	constructor(db: D1Database, options: MarketDailyScanOptions = {}) {
		this.db = db;
		this.now = options.now ?? Date.now;
		this.scans = new MarketDailyScanStore(db, options);
	}

	async list(
		scope?: DailyRecoveryScope,
		limit = 100,
		before?: DailyRecoveryCursor
	): Promise<DailyRecoveryFailure[]> {
		if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid daily recovery limit');
		const withinScope = `(?1 IS NULL OR mode = ?1) AND (?2 IS NULL OR provider = ?2)
			AND ${dailyRecoveryUnowned}`;
		const { results } = await this.db
			.prepare(
				`WITH failures AS (
				   SELECT ${failureColumns}, failure.generation, failure.kind,
				     CASE WHEN failure.replay_token IS NOT NULL THEN 'replayed'
				       WHEN status = 'complete' THEN 'complete'
				       WHEN status = 'active' AND available_at > ?3 THEN 'waiting'
				       ELSE 'ready' END AS state,
				     failure.failed_at AS failedAt
				   FROM market_daily_scan_failures AS failure
				   JOIN market_daily_scans ON market_daily_scans.id = failure.job_id
				   WHERE ${withinScope}
				   UNION ALL
				   SELECT ${failureColumns}, ${dailyRecoveryGeneration}, 'processing', 'ready', available_at
				   FROM market_daily_scans
				   WHERE ${withinScope} AND ${terminalFailure} AND NOT ${dailyRecoveryQuarantined}
				 )
				 SELECT * FROM failures
				 WHERE ?5 IS NULL OR failedAt < ?5
				   OR (failedAt = ?5 AND (jobId > ?6 OR (jobId = ?6 AND generation < ?7)))
				 ORDER BY failedAt DESC, jobId ASC, generation DESC LIMIT ?4`
			)
			.bind(
				scope?.mode ?? null,
				scope?.provider ?? null,
				this.now(),
				limit,
				before?.failedAt ?? null,
				before?.jobId ?? null,
				before?.generation ?? null
			)
			.all<DailyRecoveryFailure>();
		return results;
	}

	async listReady(scope: DailyRecoveryScope): Promise<DailyRecoveryTarget[]> {
		const { results } = await this.db
			.prepare(
				`SELECT id AS jobId, ${dailyRecoveryGeneration} AS generation FROM market_daily_scans
				 WHERE mode = ? AND (? IS NULL OR provider = ?)
				   AND status IN ('queued', 'retry', 'active') AND available_at <= ?
				   AND ${dailyRecoveryUnowned} AND NOT ${dailyRecoveryQuarantined}
				 ORDER BY available_at, id LIMIT 100`
			)
			.bind(scope.mode, scope.provider ?? null, scope.provider ?? null, this.now())
			.all<DailyRecoveryTarget>();
		return results;
	}

	async record(
		{ jobId, generation }: DailyRecoveryTarget,
		kind: DailyFailureKind
	): Promise<boolean> {
		const result = await this.db
			.prepare(
				`INSERT INTO market_daily_scan_failures (job_id, generation, kind, failed_at)
				 SELECT id, ?2, ?3, ?4 FROM market_daily_scans
				 WHERE id = ?1 AND ${dailyRecoveryGeneration} = ?2 AND ${dailyRecoveryUnowned}
				   AND status <> 'complete' AND (?3 = 'delivery' OR ${terminalFailure})
				 ON CONFLICT (job_id, generation) DO NOTHING`
			)
			.bind(jobId, generation, kind, this.now())
			.run();
		return result.meta.changes > 0;
	}

	activeUntil({ jobId, generation }: DailyRecoveryTarget): Promise<number | null> {
		return this.db
			.prepare(
				`SELECT available_at FROM market_daily_scans
				 WHERE id = ?1 AND status = 'active' AND available_at > ?2
				   AND ${dailyRecoveryGeneration} = ?3
				   AND ${dailyRecoveryUnowned} AND NOT ${dailyRecoveryQuarantined}`
			)
			.bind(jobId, this.now(), generation)
			.first<number>('available_at');
	}

	claim(
		{ jobId, generation }: DailyRecoveryTarget,
		mode: MarketDailyScanMode
	): Promise<MarketDailyScanLease | null> {
		return this.scans.claim(jobId, mode, generation);
	}

	async replay(
		{ jobId, generation }: DailyRecoveryTarget,
		{ mode, provider }: DailyRecoveryScope
	): Promise<DailyRecoveryTarget | null> {
		const now = this.now();
		const token = crypto.randomUUID();
		const replayWon = `EXISTS (
			SELECT 1 FROM market_daily_scan_failures
			WHERE job_id = ?1 AND generation = ?2 AND replay_token = ?3
		)`;
		const [marked] = await this.db.batch([
			// Upsert also covers terminal scans that settled before recovery tracking existed.
			this.db
				.prepare(
					`INSERT INTO market_daily_scan_failures (job_id, generation, kind, failed_at, replay_token)
					 SELECT id, ?2, 'processing', available_at, ?3 FROM market_daily_scans
					 WHERE id = ?1 AND mode = ?4 AND (?5 IS NULL OR provider = ?5)
					   AND ${dailyRecoveryGeneration} = ?2 AND ${dailyRecoveryUnowned}
					   AND status <> 'complete' AND (status <> 'active' OR available_at <= ?6)
					   AND (${terminalFailure} OR ${dailyRecoveryQuarantined})
					 ON CONFLICT (job_id, generation) DO UPDATE SET replay_token = excluded.replay_token
					 WHERE market_daily_scan_failures.replay_token IS NULL`
				)
				.bind(jobId, generation, token, mode, provider ?? null, now),
			this.db
				.prepare(
					`UPDATE market_daily_scan_symbols
					 SET status = 'pending', attempts = 0, error_code = NULL
					 WHERE job_id = ?1 AND status = 'failed' AND ${replayWon}`
				)
				.bind(jobId, generation, token),
			this.db
				.prepare(
					`UPDATE market_daily_scans
					 SET status = 'queued', lease_token = NULL,
					   available_at = MAX(available_at, ?4)
					 WHERE id = ?1 AND ${replayWon}`
				)
				.bind(jobId, generation, token, now)
		]);
		return marked?.meta.changes ? { jobId, generation: generation + 1 } : null;
	}
}
