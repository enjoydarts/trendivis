export type MarketIndexBackfillProvider = 'jquants' | 'eodhd';
export type MarketIndexBackfillClaim = {
	date: string;
	fromDate: string;
	token: string;
};

type CursorRow = {
	date: string;
	from_date: string;
};

const leaseDurationMs = 2 * 60_000;

function isProvider(value: unknown): value is MarketIndexBackfillProvider {
	return value === 'jquants' || value === 'eodhd';
}

function isIsoDate(value: unknown): value is string {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const timestamp = Date.parse(`${value}T00:00:00.000Z`);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function validNow(now: number) {
	return Number.isSafeInteger(now) && now >= 0;
}

export class MarketIndexBackfillStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async ready(now: number): Promise<MarketIndexBackfillProvider[]> {
		if (!validNow(now)) throw new Error('Invalid market index backfill timestamp');
		const result = await this.db
			.prepare(
				`SELECT provider FROM market_index_backfill_cursors
				WHERE next_date IS NOT NULL AND retry_at<=?
				AND (status='queued' OR (status='running' AND lease_expires_at<=?))
				ORDER BY provider`
			)
			.bind(now, now)
			.all<{ provider: string }>();
		return result.results.flatMap(({ provider }) => (isProvider(provider) ? [provider] : []));
	}

	async claim(
		provider: MarketIndexBackfillProvider,
		now: number
	): Promise<MarketIndexBackfillClaim | null> {
		if (!isProvider(provider) || !validNow(now))
			throw new Error('Invalid market index backfill claim');
		const token = crypto.randomUUID();
		const result = await this.db
			.prepare(
				`UPDATE market_index_backfill_cursors SET status='running',lease_token=?,
				lease_expires_at=?,updated_at=?
				WHERE provider=? AND next_date IS NOT NULL AND retry_at<=?
				AND (status='queued' OR (status='running' AND lease_expires_at<=?))
				RETURNING next_date AS date,from_date`
			)
			.bind(token, now + leaseDurationMs, now, provider, now, now)
			.first<CursorRow>();
		return result ? { date: result.date, fromDate: result.from_date, token } : null;
	}

	async finish(
		provider: MarketIndexBackfillProvider,
		token: string,
		nextDate: string | null,
		now: number,
		result: { saved?: boolean; missing?: boolean } = {}
	): Promise<boolean> {
		if (
			!isProvider(provider) ||
			!token ||
			(nextDate !== null && !isIsoDate(nextDate)) ||
			!validNow(now) ||
			(result.saved && result.missing)
		)
			throw new Error('Invalid market index backfill completion');
		const status = nextDate === null ? 'complete' : 'queued';
		const updated = await this.db
			.prepare(
				`UPDATE market_index_backfill_cursors SET status=?,next_date=?,retry_at=0,
				lease_token=NULL,lease_expires_at=NULL,processed_count=processed_count+1,
				saved_count=saved_count+?,missing_count=missing_count+?,updated_at=?
				WHERE provider=? AND status='running' AND lease_token=? AND lease_expires_at>?
				AND (? IS NULL OR (next_date>? AND ?>=from_date AND ?<=to_date))
				RETURNING provider`
			)
			.bind(
				status,
				nextDate,
				result.saved ? 1 : 0,
				result.missing ? 1 : 0,
				now,
				provider,
				token,
				now,
				nextDate,
				nextDate,
				nextDate,
				nextDate
			)
			.first<{ provider: string }>();
		return Boolean(updated);
	}

	async defer(
		provider: MarketIndexBackfillProvider,
		token: string,
		retryAt: number,
		now: number
	): Promise<void> {
		if (!isProvider(provider) || !token || !validNow(retryAt) || !validNow(now))
			throw new Error('Invalid market index backfill retry');
		await this.db
			.prepare(
				`UPDATE market_index_backfill_cursors SET status='queued',retry_at=?,
				lease_token=NULL,lease_expires_at=NULL,updated_at=?
				WHERE provider=? AND status='running' AND lease_token=? AND lease_expires_at>?`
			)
			.bind(retryAt, now, provider, token, now)
			.run();
	}
}
