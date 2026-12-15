import { usBenchmarkSymbol } from './insights/us-benchmark.ts';
import { isProviderSession, type ProviderError } from '@trendivis/providers';

export type MarketDailyScanSession = {
	sessionDate: string;
} & ({ provider: 'jquants'; exchange: 'JP' } | { provider: 'eodhd'; exchange: 'US' });

export type MarketDailyScanStatus =
	'queued' | 'active' | 'retry' | 'complete' | 'partial' | 'failed';
export type MarketDailyScanMode = 'fixture' | 'live';

export type MarketDailyScanJob = MarketDailyScanSession & {
	id: string;
	mode: MarketDailyScanMode;
	status: MarketDailyScanStatus;
	/** The next eligible claim time, including the current lease expiry when active. */
	availableAt: number;
};

export interface MarketDailyScanLease {
	job: MarketDailyScanJob;
	leaseToken: string;
	leaseExpiresAt: number;
}

export interface MarketDailyScanStep {
	symbol: string;
	cursor: string | null;
	pages: number;
	/** Number of failures on the current page. A successful checkpoint resets it. */
	attempts: number;
}

const failureCodes = ['no_data', 'storage_error', 'unexpected', 'not_configured'] as const;
export type MarketDailyScanErrorCode = ProviderError['code'] | (typeof failureCodes)[number];
const safeErrorCodes = new Set<MarketDailyScanErrorCode>([
	'invalid_request',
	'invalid_response',
	'budget_exhausted',
	'authentication',
	'rate_limited',
	'http_error',
	'transport_error',
	...failureCodes
]);

export interface MarketDailyScanSymbol extends MarketDailyScanStep {
	status: 'pending' | 'complete' | 'failed';
	errorCode: MarketDailyScanErrorCode | null;
}

export interface MarketDailyScanOptions {
	now?: () => number;
	leaseMs?: number;
	maxPageAttempts?: number;
	retryBaseMs?: number;
}

interface MarketDailyScanListOptions {
	mode?: MarketDailyScanMode;
	provider?: MarketDailyScanSession['provider'];
	limit?: number;
	excludeBackfillOwned?: boolean;
}

const jobFields =
	'id, mode, provider, exchange, session_date AS sessionDate, status, available_at AS availableAt';
const claimable = "mode = ? AND status IN ('queued', 'retry', 'active') AND available_at <= ?";
export const dailyRecoveryGeneration = `COALESCE((
	SELECT MAX(generation) + 1 FROM market_daily_scan_failures
	WHERE job_id = market_daily_scans.id AND replay_token IS NOT NULL
), 0)`;
export const dailyRecoveryUnowned = `NOT EXISTS (
	SELECT 1 FROM market_jquants_backfill_jobs WHERE job_id = market_daily_scans.id
)`;
export const dailyRecoveryQuarantined = `EXISTS (
	SELECT 1 FROM market_daily_scan_failures
	WHERE job_id = market_daily_scans.id AND generation = ${dailyRecoveryGeneration}
)`;

const ownsLease = "id = ?1 AND status = 'active' AND lease_token = ?2 AND available_at > ?3";
const currentStep = `job_id = ?1 AND symbol = ?4 AND status = 'pending'
	AND pages = ?5 AND attempts = ?6 AND cursor IS ?7
	AND EXISTS (SELECT 1 FROM market_daily_scans WHERE ${ownsLease})`;

function positiveInteger(value: number) {
	return Number.isSafeInteger(value) && value > 0;
}

export class MarketDailyScanStore {
	private readonly db: D1Database;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly maxPageAttempts: number;
	private readonly retryBaseMs: number;

	constructor(db: D1Database, options: MarketDailyScanOptions = {}) {
		this.db = db;
		this.now = options.now ?? Date.now;
		this.leaseMs = options.leaseMs ?? 5 * 60_000;
		this.maxPageAttempts = options.maxPageAttempts ?? 3;
		this.retryBaseMs = options.retryBaseMs ?? 60_000;
		if (![this.leaseMs, this.maxPageAttempts, this.retryBaseMs].every(positiveInteger)) {
			throw new Error('Invalid daily scan lease or retry settings');
		}
	}

	/** Snapshot US or synthetic symbols. Live JP jobs process the dated master and daily pages. */
	async ensure(
		session: MarketDailyScanSession & { mode?: MarketDailyScanMode; includeUsBenchmark?: boolean }
	): Promise<MarketDailyScanJob> {
		const { provider, exchange, sessionDate, mode = 'live' } = session;
		if (
			(mode !== 'fixture' && mode !== 'live') ||
			!isProviderSession(sessionDate) ||
			!(
				(provider === 'jquants' && exchange === 'JP') ||
				(provider === 'eodhd' && exchange === 'US')
			)
		) {
			throw new Error('Invalid daily scan session');
		}
		const id = crypto.randomUUID();
		const wholeMarket = mode === 'live' && provider === 'jquants' ? 1 : 0;
		const benchmark =
			mode === 'live' && provider === 'eodhd' && session.includeUsBenchmark
				? usBenchmarkSymbol
				: null;
		const [, , result] = await this.db.batch<MarketDailyScanJob>([
			this.db
				.prepare(
					`INSERT INTO market_daily_scans (id, mode, provider, exchange, session_date, available_at, status)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN ?7 = 1 OR ?8 IS NOT NULL OR EXISTS (
					   SELECT 1 FROM market_watchlist WHERE provider = ?3 AND enabled = 1
					 ) THEN 'queued' ELSE 'complete' END)
					 ON CONFLICT (mode, provider, exchange, session_date) DO NOTHING`
				)
				.bind(id, mode, provider, exchange, sessionDate, this.now(), wholeMarket, benchmark),
			this.db
				.prepare(
					`INSERT INTO market_daily_scan_symbols (job_id, symbol)
					 SELECT ?1, work.symbol FROM (
					   SELECT symbol FROM market_watchlist WHERE provider = ?2 AND enabled = 1 AND ?3 = 0
					   UNION SELECT '@master' WHERE ?3 = 1
					   UNION SELECT '@prices' WHERE ?3 = 1
					   UNION SELECT ?4 WHERE ?4 IS NOT NULL
					 ) AS work WHERE EXISTS (SELECT 1 FROM market_daily_scans WHERE id = ?1)`
				)
				.bind(id, provider, wholeMarket, benchmark),
			this.db
				.prepare(
					`SELECT ${jobFields} FROM market_daily_scans
					 WHERE mode = ? AND provider = ? AND exchange = ? AND session_date = ?`
				)
				.bind(mode, provider, exchange, sessionDate)
		]);
		const job = result?.results[0];
		if (!job) throw new Error('Daily scan job was not saved');
		return job;
	}

	private selectJob(jobId: string) {
		return this.db.prepare(`SELECT ${jobFields} FROM market_daily_scans WHERE id = ?`).bind(jobId);
	}

	get(jobId: string): Promise<MarketDailyScanJob | null> {
		return this.selectJob(jobId).first<MarketDailyScanJob>();
	}

	findSession(session: MarketDailyScanSession, mode: MarketDailyScanMode) {
		return this.db
			.prepare(
				`SELECT ${jobFields} FROM market_daily_scans
			WHERE provider = ? AND exchange = ? AND session_date = ? AND mode = ?`
			)
			.bind(session.provider, session.exchange, session.sessionDate, mode)
			.first<MarketDailyScanJob>();
	}

	async backfillOwns(jobId: string): Promise<boolean> {
		return Boolean(
			await this.db
				.prepare('SELECT 1 FROM market_jquants_backfill_jobs WHERE job_id = ?')
				.bind(jobId)
				.first()
		);
	}

	async listReady({
		mode = 'live',
		provider,
		limit = 100,
		excludeBackfillOwned = false
	}: MarketDailyScanListOptions = {}): Promise<MarketDailyScanJob[]> {
		if (!positiveInteger(limit)) throw new Error('Invalid ready daily scan limit');
		const { results } = await this.db
			.prepare(
				`SELECT ${jobFields} FROM market_daily_scans WHERE ${claimable}
				 AND (? IS NULL OR provider = ?)
				 ${excludeBackfillOwned ? 'AND NOT EXISTS (SELECT 1 FROM market_jquants_backfill_jobs WHERE job_id = market_daily_scans.id)' : ''}
				 ORDER BY available_at, id LIMIT ?`
			)
			.bind(mode, this.now(), provider ?? null, provider ?? null, limit)
			.all<MarketDailyScanJob>();
		return results;
	}

	async listRecent({ mode, limit = 100 }: MarketDailyScanListOptions = {}): Promise<
		MarketDailyScanJob[]
	> {
		if (!positiveInteger(limit)) throw new Error('Invalid recent daily scan limit');
		const { results } = await this.db
			.prepare(
				`SELECT ${jobFields} FROM market_daily_scans WHERE ?1 IS NULL OR mode = ?1
				 ORDER BY session_date DESC, id LIMIT ?2`
			)
			.bind(mode ?? null, limit)
			.all<MarketDailyScanJob>();
		return results;
	}

	async claim(
		jobId: string,
		mode: MarketDailyScanMode = 'live',
		generation?: number
	): Promise<MarketDailyScanLease | null> {
		const now = this.now();
		const token = crypto.randomUUID();
		const expires = now + this.leaseMs;
		const fence =
			generation === undefined
				? ''
				: `AND ${dailyRecoveryUnowned}
				   AND ${dailyRecoveryGeneration} = ? AND NOT ${dailyRecoveryQuarantined}`;
		const args = [token, expires, jobId, mode, now];
		if (generation !== undefined) args.push(generation);
		const job = await this.db
			.prepare(
				`UPDATE market_daily_scans SET status = 'active', lease_token = ?, available_at = ?
				 WHERE id = ? AND ${claimable} ${fence} RETURNING ${jobFields}`
			)
			.bind(...args)
			.first<MarketDailyScanJob>();
		return job ? { job, leaseToken: token, leaseExpiresAt: expires } : null;
	}

	heartbeat(jobId: string, leaseToken: string): Promise<number | null> {
		const now = this.now();
		return this.db
			.prepare(
				`UPDATE market_daily_scans SET available_at = MAX(available_at, ?4)
				 WHERE ${ownsLease} RETURNING available_at`
			)
			.bind(jobId, leaseToken, now, now + this.leaseMs)
			.first<number>('available_at');
	}

	release(jobId: string, leaseToken: string): Promise<MarketDailyScanJob | null> {
		return this.db
			.prepare(
				`UPDATE market_daily_scans SET status = 'queued', lease_token = NULL, available_at = ?3
				 WHERE ${ownsLease} RETURNING ${jobFields}`
			)
			.bind(jobId, leaseToken, this.now())
			.first<MarketDailyScanJob>();
	}

	next(jobId: string, leaseToken: string): Promise<MarketDailyScanStep | null> {
		return this.db
			.prepare(
				`SELECT symbol, cursor, pages, attempts FROM market_daily_scan_symbols
				 WHERE job_id = ?1 AND status = 'pending'
				 AND EXISTS (SELECT 1 FROM market_daily_scans WHERE ${ownsLease})
				 ORDER BY symbol LIMIT 1`
			)
			.bind(jobId, leaseToken, this.now())
			.first<MarketDailyScanStep>();
	}

	waitForBudget(
		jobId: string,
		leaseToken: string,
		step: MarketDailyScanStep,
		availableAt: number
	): Promise<MarketDailyScanJob | null> {
		const now = this.now();
		if (!Number.isSafeInteger(availableAt) || availableAt <= now) {
			throw new Error('Invalid provider budget reset time');
		}
		return this.db
			.prepare(
				`UPDATE market_daily_scans SET status = 'retry', lease_token = NULL, available_at = ?8
				 WHERE id = ?1 AND EXISTS (
				   SELECT 1 FROM market_daily_scan_symbols WHERE ${currentStep}
				 ) RETURNING ${jobFields}`
			)
			.bind(
				jobId,
				leaseToken,
				now,
				step.symbol,
				step.pages,
				step.attempts,
				step.cursor,
				availableAt
			)
			.first<MarketDailyScanJob>();
	}

	async listSymbols(jobId: string): Promise<MarketDailyScanSymbol[]> {
		const { results } = await this.db
			.prepare(
				`SELECT symbol, cursor, pages, attempts, status, error_code AS errorCode
				 FROM market_daily_scan_symbols WHERE job_id = ? ORDER BY symbol`
			)
			.bind(jobId)
			.all<MarketDailyScanSymbol>();
		return results;
	}

	/** Advance only after durably saving the page. A redelivery can replay the current cursor. */
	checkpoint(
		jobId: string,
		leaseToken: string,
		step: MarketDailyScanStep,
		nextCursor: string | null
	): Promise<MarketDailyScanJob | null> {
		if (
			nextCursor !== null &&
			(!nextCursor.trim() || nextCursor.length > 4096 || nextCursor === step.cursor)
		) {
			throw new Error('Invalid daily scan page cursor');
		}
		const now = this.now();
		const update = this.db
			.prepare(
				`UPDATE market_daily_scan_symbols SET cursor = ?8, pages = pages + 1, attempts = 0,
				 error_code = NULL, status = CASE WHEN ?8 IS NULL THEN 'complete' ELSE 'pending' END
				 WHERE ${currentStep}`
			)
			.bind(
				jobId,
				leaseToken,
				now,
				step.symbol,
				step.pages,
				step.attempts,
				step.cursor,
				nextCursor
			);
		const settle = nextCursor === null ? this.settle(jobId, leaseToken, now) : undefined;
		return this.updateStep(jobId, update, settle);
	}

	fail(
		jobId: string,
		leaseToken: string,
		step: MarketDailyScanStep,
		code: MarketDailyScanErrorCode,
		{ retryable, retryAfterMs = 0 }: { retryable: boolean; retryAfterMs?: number }
	): Promise<MarketDailyScanJob | null> {
		if (!safeErrorCodes.has(code) || !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0) {
			throw new Error('Invalid daily scan failure');
		}
		const now = this.now();
		const retry = retryable && step.attempts + 1 < this.maxPageAttempts;
		const update = this.db
			.prepare(
				`UPDATE market_daily_scan_symbols SET attempts = attempts + 1, error_code = ?8, status = ?9
				 WHERE ${currentStep}`
			)
			.bind(
				jobId,
				leaseToken,
				now,
				step.symbol,
				step.pages,
				step.attempts,
				step.cursor,
				code,
				retry ? 'pending' : 'failed'
			);
		const settle = retry
			? this.defer(jobId, leaseToken, now, step, retryAfterMs)
			: this.settle(jobId, leaseToken, now);
		const dependentFailure =
			!retry && step.symbol === '@master'
				? this.db
						.prepare(
							`UPDATE market_daily_scan_symbols SET status = 'failed', error_code = ?4
				 WHERE job_id = ?1 AND symbol = '@prices' AND status = 'pending'
				 AND EXISTS (SELECT 1 FROM market_daily_scans WHERE ${ownsLease})
				 AND EXISTS (SELECT 1 FROM market_daily_scan_symbols
				   WHERE job_id = ?1 AND symbol = '@master' AND status = 'failed')`
						)
						.bind(jobId, leaseToken, now, code)
				: undefined;
		return this.updateStep(jobId, update, settle, dependentFailure);
	}

	private async updateStep(
		jobId: string,
		update: D1PreparedStatement,
		transition?: D1PreparedStatement,
		dependentFailure?: D1PreparedStatement
	) {
		const batch = [update];
		if (dependentFailure) batch.push(dependentFailure);
		if (transition) batch.push(transition);
		batch.push(this.selectJob(jobId));
		const results = await this.db.batch<MarketDailyScanJob>(batch);
		return results[0]?.meta.changes ? (results.at(-1)?.results[0] ?? null) : null;
	}

	private defer(
		jobId: string,
		leaseToken: string,
		now: number,
		step: MarketDailyScanStep,
		retryAfterMs: number
	) {
		const backoff = Math.min(this.retryBaseMs * 2 ** step.attempts, 60 * 60_000);
		return this.db
			.prepare(
				`UPDATE market_daily_scans SET status = 'retry', lease_token = NULL, available_at = ?4
				 WHERE ${ownsLease} AND EXISTS (
				   SELECT 1 FROM market_daily_scan_symbols
				   WHERE job_id = ?1 AND symbol = ?5 AND status = 'pending'
				     AND pages = ?6 AND attempts = ?7 AND cursor IS ?8
				 )`
			)
			.bind(
				jobId,
				leaseToken,
				now,
				now + Math.max(backoff, retryAfterMs),
				step.symbol,
				step.pages,
				step.attempts + 1,
				step.cursor
			);
	}

	private settle(jobId: string, leaseToken: string, now: number) {
		return this.db
			.prepare(
				`UPDATE market_daily_scans SET lease_token = NULL, available_at = ?3, status = CASE
				   WHEN NOT EXISTS (
				     SELECT 1 FROM market_daily_scan_symbols WHERE job_id = ?1 AND status = 'failed'
				   ) THEN 'complete'
				   WHEN EXISTS (
				     SELECT 1 FROM market_daily_scan_symbols WHERE job_id = ?1 AND status = 'complete'
				   ) THEN 'partial' ELSE 'failed' END
				 WHERE ${ownsLease} AND NOT EXISTS (
				   SELECT 1 FROM market_daily_scan_symbols WHERE job_id = ?1 AND status = 'pending'
				 )`
			)
			.bind(jobId, leaseToken, now);
	}
}
