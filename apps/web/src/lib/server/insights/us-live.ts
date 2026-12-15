import {
	createEodhdInsightsClient,
	exchangeSessions,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';

type Env = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
};

export type UsLiveQuote = {
	symbol: string;
	timestamp: number;
	close: number;
	previousClose: number | null;
	volume: number | null;
};

export type UsLiveSummary = {
	session: string;
	slot: number;
	observedAt: number;
	quoteTimestamp: number;
	quoteCount: number;
	freshCount: number;
	risingCount: number;
	flatCount: number;
	fallingCount: number;
};

const bulkLiveUnits = 100;
const slotInterval = 15 * 60_000;

function isQuote(value: unknown): value is UsLiveQuote {
	if (!value || typeof value !== 'object') return false;
	const quote = value as Record<string, unknown>;
	return (
		typeof quote.symbol === 'string' &&
		/^[A-Z0-9.^_-]{1,32}$/.test(quote.symbol) &&
		typeof quote.timestamp === 'number' &&
		Number.isSafeInteger(quote.timestamp) &&
		typeof quote.close === 'number' &&
		Number.isFinite(quote.close) &&
		quote.close > 0 &&
		(quote.previousClose === null ||
			(typeof quote.previousClose === 'number' &&
				Number.isFinite(quote.previousClose) &&
				quote.previousClose > 0)) &&
		(quote.volume === null ||
			(typeof quote.volume === 'number' && Number.isSafeInteger(quote.volume) && quote.volume >= 0))
	);
}

async function latestRoster(db: D1Database, session: string) {
	const job = await db
		.prepare(
			`SELECT session_date AS session FROM insights_us_universe_jobs
			 WHERE session_date <= ? ORDER BY session_date DESC LIMIT 1`
		)
		.bind(session)
		.first<{ session: string }>();
	if (!job) return null;
	const rows = await db
		.prepare(
			`SELECT symbol FROM insights_us_universe_symbols
			 WHERE session_date = ?`
		)
		.bind(job.session)
		.all<{ symbol: string }>();
	return { session: job.session, symbols: new Set(rows.results.map((row) => row.symbol)) };
}

/** Fetch one complete US exchange quote snapshot for an authenticated, scheduled slot. */
export async function collectUsLive(
	env: Env,
	session: string,
	slot: number,
	closesAt: number,
	options: { requestFetch?: typeof fetch; now?: number; calendarYears?: ExchangeCalendarYears } = {}
): Promise<boolean> {
	if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(closesAt)) return false;
	const calendar = exchangeSessions('US', session, session, options.calendarYears)?.[0];
	if (!calendar || typeof calendar.opensAt !== 'string' || typeof calendar.closesAt !== 'string')
		return false;
	const opensAt = Date.parse(calendar.opensAt);
	const close = Math.min(Date.parse(calendar.closesAt), closesAt);
	if (slot < opensAt + slotInterval || slot > close || (slot - opensAt) % slotInterval !== 0)
		return false;
	const now = options.now ?? Date.now();
	if (!Number.isSafeInteger(now) || slot > now || now > close + slotInterval) return false;
	const roster = await latestRoster(env.DB, session);
	if (!roster?.symbols.size) return false;
	const claimed = await env.DB.prepare(
		`INSERT INTO insights_us_live_slots(session_date, slot_at, status, updated_at)
			 VALUES (?, ?, 'running', ?) ON CONFLICT(session_date, slot_at) DO NOTHING RETURNING slot_at`
	)
		.bind(session, slot, now)
		.first<{ slot_at: number }>();
	if (!claimed) return false;
	try {
		const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
		if (!key) throw new Error('Market vault is not configured');
		const apiKey = await new MarketVault(env.DB, key).read('eodhd');
		if (!apiKey) throw new Error('EODHD credential is not configured');
		const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
		const client = createEodhdInsightsClient(apiKey, options.requestFetch, 2);
		const reservation = await budget.reserve('eodhd', bulkLiveUnits, new Date(now));
		if (!reservation) {
			// No provider request occurred, so this slot may be retried if policy is adjusted.
			await env.DB.prepare(
				"DELETE FROM insights_us_live_slots WHERE session_date=? AND slot_at=? AND status='running'"
			)
				.bind(session, slot)
				.run();
			return false;
		}
		let used = 0;
		try {
			const usage = await client.usage().catch(() => null);
			const day = new Date(now).toISOString().slice(0, 10);
			if (
				usage &&
				usage.date <= day &&
				Math.max(0, usage.dailyLimit - (usage.date === day ? usage.calls : 0)) + usage.extraLimit <
					bulkLiveUnits
			) {
				await env.DB.prepare(
					"DELETE FROM insights_us_live_slots WHERE session_date=? AND slot_at=? AND status='running'"
				)
					.bind(session, slot)
					.run();
				return false;
			}
			used = bulkLiveUnits;
			const received = await client.liveUs();
			const symbols = new Set<string>();
			const accepted: UsLiveQuote[] = [];
			const latestAllowed = Math.min(slot, close);
			for (const quote of received) {
				if (!isQuote(quote) || !roster.symbols.has(quote.symbol) || symbols.has(quote.symbol))
					continue;
				// Delayed data is expected. Restrict observations to this exchange session and the slot.
				if (
					quote.timestamp < Math.max(opensAt, slot - 30 * 60_000) ||
					quote.timestamp > latestAllowed
				)
					continue;
				symbols.add(quote.symbol);
				accepted.push(quote);
			}
			accepted.sort((a, b) => a.symbol.localeCompare(b.symbol));
			if (!accepted.length) {
				await env.DB.prepare(
					"UPDATE insights_us_live_slots SET status='empty', updated_at=? WHERE session_date=? AND slot_at=? AND status='running'"
				)
					.bind(now, session, slot)
					.run();
				return false;
			}
			const observedAt = now;
			const objectKey = `insights/us-live/${session}/${slot}.json`;
			await env.HISTORY.put(
				objectKey,
				JSON.stringify({ session, slot, observedAt, quotes: accepted }),
				{
					httpMetadata: { contentType: 'application/json' }
				}
			);
			const quoteTimestamp = Math.max(...accepted.map((quote) => quote.timestamp));
			const result = await env.DB.prepare(
				`UPDATE insights_us_live_slots SET status='complete', object_key=?, quote_timestamp=?, quote_count=?, updated_at=?
			 WHERE session_date=? AND slot_at=? AND status='running'`
			)
				.bind(objectKey, quoteTimestamp, accepted.length, observedAt, session, slot)
				.run();
			return (result.meta.changes ?? 0) === 1;
		} finally {
			await budget.settle(reservation, used);
		}
	} catch (error) {
		await env.DB.prepare(
			"UPDATE insights_us_live_slots SET status='failed', updated_at=? WHERE session_date=? AND slot_at=? AND status='running'"
		)
			.bind(now, session, slot)
			.run();
		throw error;
	}
}

/** Read only the newest successful observation and return aggregate freshness for page rendering. */
export async function readUsLive(db: D1Database, bucket: R2Bucket): Promise<UsLiveSummary | null> {
	const row = await db
		.prepare(
			`SELECT session_date AS session, slot_at AS slot, updated_at AS observedAt,
			 quote_timestamp AS quoteTimestamp, quote_count AS quoteCount, object_key AS objectKey
			 FROM insights_us_live_slots WHERE status='complete' AND object_key IS NOT NULL
			 ORDER BY session_date DESC, slot_at DESC LIMIT 1`
		)
		.first<{
			session: string;
			slot: number;
			observedAt: number;
			quoteTimestamp: number;
			quoteCount: number;
			objectKey: string;
		}>();
	if (!row) return null;
	const object = await bucket.get(row.objectKey);
	if (!object) return null;
	const payload = (await object.json()) as { quotes?: unknown };
	if (!Array.isArray(payload.quotes)) return null;
	const freshQuotes = payload.quotes.filter(
		(quote): quote is UsLiveQuote =>
			isQuote(quote) && quote.timestamp <= row.slot && row.slot - quote.timestamp <= 30 * 60_000
	);
	let risingCount = 0;
	let flatCount = 0;
	let fallingCount = 0;
	for (const quote of freshQuotes) {
		if (quote.previousClose === null) continue;
		if (quote.close > quote.previousClose) risingCount++;
		else if (quote.close < quote.previousClose) fallingCount++;
		else flatCount++;
	}
	return {
		session: row.session,
		slot: row.slot,
		observedAt: row.observedAt,
		quoteTimestamp: freshQuotes.reduce(
			(latest, quote) => Math.max(latest, quote.timestamp),
			row.quoteTimestamp
		),
		quoteCount: row.quoteCount,
		freshCount: freshQuotes.length,
		risingCount,
		flatCount,
		fallingCount
	};
}
