import type { MarketVaultProvider } from './market-vault.ts';

export interface MarketBudgetConfig {
	MARKET_JQUANTS_DAILY_CALL_LIMIT?: string | number;
	MARKET_JQUANTS_MONTHLY_CALL_LIMIT?: string | number;
	MARKET_EODHD_DAILY_CALL_LIMIT?: string | number;
	MARKET_EODHD_MONTHLY_CALL_LIMIT?: string | number;
}

export interface MarketBudgetPolicy {
	daily: number;
	monthly: number;
}

export function jquantsPacingLimit(backfillMode: string | undefined, topixMode?: string) {
	return backfillMode === 'live' || topixMode === 'live' ? 5 : undefined;
}
const noHeadroom = { daily: 0, monthly: 0 };

type MarketBudgetLimits = Record<MarketVaultProvider, MarketBudgetPolicy>;

export interface MarketBudgetReservation {
	id: string;
	provider: MarketVaultProvider;
	cap: number;
	day: string;
	month: string;
}

interface MarketBudgetPeriod {
	limit: number;
	committed: number;
	reserved: number;
	remaining: number;
	resetsAt: string;
}

export interface MarketBudgetStatus {
	provider: MarketVaultProvider;
	day: MarketBudgetPeriod;
	month: MarketBudgetPeriod;
}

function validLimit(limit: unknown): limit is number {
	return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0;
}

function configuredLimit(value: string | number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const limit = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
	return validLimit(limit) ? limit : 0;
}

/** Manual-use defaults. Zero and invalid overrides block reservations for that period. */
export function marketBudgetLimits(config: MarketBudgetConfig = {}): MarketBudgetLimits {
	return {
		jquants: {
			daily: configuredLimit(config.MARKET_JQUANTS_DAILY_CALL_LIMIT, 100),
			monthly: configuredLimit(config.MARKET_JQUANTS_MONTHLY_CALL_LIMIT, 3000)
		},
		eodhd: {
			daily: configuredLimit(config.MARKET_EODHD_DAILY_CALL_LIMIT, 20),
			monthly: configuredLimit(config.MARKET_EODHD_MONTHLY_CALL_LIMIT, 600)
		}
	};
}

function utcPeriods(now: Date) {
	const date = now.toISOString();
	const reset = new Date(now);
	reset.setUTCHours(0, 0, 0, 0);
	reset.setUTCDate(reset.getUTCDate() + 1);
	const dayResetsAt = reset.toISOString();
	reset.setTime(now.getTime());
	reset.setUTCHours(0, 0, 0, 0);
	reset.setUTCMonth(reset.getUTCMonth() + 1, 1);
	return {
		day: date.slice(0, 10),
		month: date.slice(0, 7),
		dayResetsAt,
		monthResetsAt: reset.toISOString()
	};
}

function budgetPeriod(
	limit: number,
	committed: number,
	reserved: number,
	resetsAt: string
): MarketBudgetPeriod {
	return {
		limit,
		committed,
		reserved,
		remaining: Math.max(0, limit - committed - reserved),
		resetsAt
	};
}

interface Usage extends MarketBudgetPolicy {
	day_committed: number;
	day_reserved: number;
	month_committed: number;
	month_reserved: number;
}

export class MarketBudget {
	readonly db: D1Database;
	readonly limits: MarketBudgetLimits;
	private readonly requirePolicy: boolean;
	private readonly jquantsHeadroom: MarketBudgetPolicy;
	private readonly jquantsRequestsPerMinute?: number;

	constructor(
		db: D1Database,
		limits = marketBudgetLimits(),
		{
			requirePolicy = false,
			jquantsHeadroom = noHeadroom,
			jquantsRequestsPerMinute
		}: {
			requirePolicy?: boolean;
			jquantsHeadroom?: MarketBudgetPolicy;
			jquantsRequestsPerMinute?: number;
		} = {}
	) {
		if (
			!validLimit(jquantsHeadroom.daily) ||
			!validLimit(jquantsHeadroom.monthly) ||
			(jquantsRequestsPerMinute !== undefined && !validLimit(jquantsRequestsPerMinute))
		) {
			throw new RangeError('Invalid J-Quants call limits');
		}
		this.db = db;
		this.limits = limits;
		this.requirePolicy = requirePolicy;
		this.jquantsHeadroom = jquantsHeadroom;
		this.jquantsRequestsPerMinute = jquantsRequestsPerMinute;
	}

	private fallbackLimits(provider: MarketVaultProvider): MarketBudgetPolicy {
		return this.requirePolicy ? { daily: 0, monthly: 0 } : this.limits[provider];
	}

	private headroom(provider: MarketVaultProvider) {
		return provider === 'jquants' ? this.jquantsHeadroom : noHeadroom;
	}

	async takeRequestSlot(provider: MarketVaultProvider, now: Date): Promise<boolean> {
		const limit = this.jquantsRequestsPerMinute;
		if (provider !== 'jquants' || limit === undefined) return true;
		const time = now.getTime();
		if (!Number.isSafeInteger(time) || time < 0) throw new RangeError('Invalid request time');
		const boundary = time - 60_000;
		const [, inserted] = await this.db.batch([
			this.db
				.prepare(
					`DELETE FROM market_jquants_request_slots WHERE id IN (
				SELECT id FROM market_jquants_request_slots WHERE acquired_at <= ? ORDER BY acquired_at LIMIT 128
			)`
				)
				.bind(boundary),
			this.db
				.prepare(
					`INSERT INTO market_jquants_request_slots(acquired_at)
				SELECT ?1 WHERE (SELECT count(*) FROM market_jquants_request_slots WHERE acquired_at > ?2) < ?3
			`
				)
				.bind(time, boundary, limit)
		]);
		return inserted.meta.changes === 1;
	}

	async policy(provider: MarketVaultProvider): Promise<MarketBudgetPolicy | null> {
		return this.db
			.prepare(
				`SELECT daily_limit AS daily, monthly_limit AS monthly
				 FROM market_budget_policies WHERE provider = ?1`
			)
			.bind(provider)
			.first<MarketBudgetPolicy>();
	}

	async setPolicy(
		provider: MarketVaultProvider,
		{ daily, monthly }: MarketBudgetPolicy
	): Promise<void> {
		if (!validLimit(daily) || !validLimit(monthly)) throw new RangeError('Invalid call budget');
		await this.db
			.prepare(
				`INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit)
				 VALUES (?1, ?2, ?3)
				 ON CONFLICT (provider) DO UPDATE
				 SET daily_limit = excluded.daily_limit, monthly_limit = excluded.monthly_limit`
			)
			.bind(provider, daily, monthly)
			.run();
	}

	async reserve(
		provider: MarketVaultProvider,
		calls: number,
		now = new Date()
	): Promise<MarketBudgetReservation | null> {
		if (!Number.isSafeInteger(calls) || calls <= 0)
			throw new RangeError('Invalid call reservation');
		const fallback = this.fallbackLimits(provider);
		const { day, month } = utcPeriods(now);
		const headroom = this.headroom(provider);
		const id = crypto.randomUUID();
		// D1 reads the policy, checks usage, and charges the reservation in one write statement.
		const row = await this.db
			.prepare(
				`INSERT INTO market_budget_reservations (id, provider, utc_day, utc_month, reserved_calls)
				 SELECT ?1, ?2, ?3, ?4, ?5
				 FROM (
				     SELECT COALESCE(SUM(CASE WHEN utc_day = ?3 THEN COALESCE(actual_calls, reserved_calls) END), 0) AS day_used,
				            COALESCE(SUM(COALESCE(actual_calls, reserved_calls)), 0) AS month_used
				     FROM market_budget_reservations WHERE provider = ?2 AND utc_month = ?4
				 )
				 LEFT JOIN market_budget_policies AS policy ON policy.provider = ?2
				 WHERE day_used <= COALESCE(policy.daily_limit, ?6) - ?5 - ?8
				   AND month_used <= COALESCE(policy.monthly_limit, ?7) - ?5 - ?9
				 RETURNING id`
			)
			.bind(
				id,
				provider,
				day,
				month,
				calls,
				fallback.daily,
				fallback.monthly,
				headroom.daily,
				headroom.monthly
			)
			.first<{ id: string }>();
		return row ? { id, provider, cap: calls, day, month } : null;
	}

	async settle(reservation: MarketBudgetReservation, actualCalls: number): Promise<void> {
		if (!Number.isSafeInteger(actualCalls) || actualCalls < 0 || actualCalls > reservation.cap)
			throw new RangeError('Actual calls must be within the reservation');
		const { id, provider, day, month, cap } = reservation;
		const row = await this.db
			.prepare(
				`UPDATE market_budget_reservations SET actual_calls = ?1
				 WHERE id = ?2 AND provider = ?3 AND utc_day = ?4 AND utc_month = ?5 AND reserved_calls = ?6
				   AND (actual_calls IS NULL OR actual_calls = ?1)
				 RETURNING id`
			)
			.bind(actualCalls, id, provider, day, month, cap)
			.first<{ id: string }>();
		if (!row) throw new Error('Call reservation is missing or settled with a different count');
	}

	async status(provider: MarketVaultProvider, now = new Date()): Promise<MarketBudgetStatus> {
		const { day, month, dayResetsAt, monthResetsAt } = utcPeriods(now);
		const fallback = this.fallbackLimits(provider);
		const headroom = this.headroom(provider);
		const usage = await this.db
			.prepare(
				`SELECT usage.*,
				        MAX(0, COALESCE(policy.daily_limit, ?4) - ?6) AS daily,
				        MAX(0, COALESCE(policy.monthly_limit, ?5) - ?7) AS monthly
				 FROM (
				     SELECT COALESCE(SUM(CASE WHEN utc_day = ?1 THEN actual_calls END), 0) AS day_committed,
				            COALESCE(SUM(CASE WHEN utc_day = ?1 AND actual_calls IS NULL THEN reserved_calls END), 0) AS day_reserved,
				            COALESCE(SUM(actual_calls), 0) AS month_committed,
				            COALESCE(SUM(CASE WHEN actual_calls IS NULL THEN reserved_calls END), 0) AS month_reserved
				     FROM market_budget_reservations WHERE provider = ?2 AND utc_month = ?3
				 ) AS usage
				 LEFT JOIN market_budget_policies AS policy ON policy.provider = ?2`
			)
			.bind(
				day,
				provider,
				month,
				fallback.daily,
				fallback.monthly,
				headroom.daily,
				headroom.monthly
			)
			.first<Usage>();
		if (!usage) throw new Error('Could not read provider call usage');
		return {
			provider,
			day: budgetPeriod(usage.daily, usage.day_committed, usage.day_reserved, dayResetsAt),
			month: budgetPeriod(usage.monthly, usage.month_committed, usage.month_reserved, monthResetsAt)
		};
	}
}
