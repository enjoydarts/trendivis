import { createEodhdInsightsClient } from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';

type Env = MarketBudgetConfig & { DB: D1Database; MARKET_DATA_VAULT_KEY?: string };

export type UsdJpyQuote = { rate: number; quoteTimestamp: number; observedAt: number };

export const usdJpyCron = '*/5 * * * *';
const pollInterval = 5 * 60_000;
const maxObservationAge = 30 * 60_000;
const forexTime = new Intl.DateTimeFormat('en-US', {
	timeZone: 'America/New_York',
	weekday: 'short',
	hour: 'numeric',
	hourCycle: 'h23'
});

function forexOpen(at: number) {
	const parts = forexTime.formatToParts(at);
	const day = parts.find(({ type }) => type === 'weekday')?.value;
	const hour = Number(parts.find(({ type }) => type === 'hour')?.value);
	if (day === 'Sat') return false;
	if (day === 'Sun') return hour >= 17;
	if (day === 'Fri') return hour < 17;
	return true;
}

export async function collectUsdJpy(
	env: Env,
	scheduledAt: number,
	options: { requestFetch?: typeof fetch; now?: number } = {}
) {
	const now = options.now ?? Date.now();
	if (
		!Number.isSafeInteger(scheduledAt) ||
		!forexOpen(scheduledAt) ||
		scheduledAt > now ||
		now - scheduledAt >= pollInterval
	)
		return false;
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key) return false;
	const apiKey = await new MarketVault(env.DB, key).read('eodhd');
	if (!apiKey) return false;
	const client = createEodhdInsightsClient(apiKey, options.requestFetch, 1);
	const lastSlot = Math.floor(scheduledAt / pollInterval) * pollInterval;
	const claim = await env.DB.prepare(
		`INSERT INTO insights_latest_usd_jpy(id, last_slot) VALUES (1, ?)
		 ON CONFLICT(id) DO UPDATE SET last_slot=excluded.last_slot
		 WHERE excluded.last_slot > insights_latest_usd_jpy.last_slot`
	)
		.bind(lastSlot)
		.run();
	if (claim.meta.changes !== 1) return false;
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	const reservation = await budget.reserve('eodhd', 1, new Date(now));
	if (!reservation) return false;
	const quote = await client.liveUsdJpy().finally(() => budget.settle(reservation, 1));
	const observedAt = options.now ?? Date.now();
	if (quote.quoteTimestamp > observedAt || observedAt - quote.quoteTimestamp > maxObservationAge)
		return false;
	const result = await env.DB.prepare(
		`UPDATE insights_latest_usd_jpy SET rate=?, quote_timestamp=?, observed_at=?
		 WHERE id=1 AND (quote_timestamp IS NULL OR quote_timestamp < ?)`
	)
		.bind(quote.rate, quote.quoteTimestamp, observedAt, quote.quoteTimestamp)
		.run();
	return result.meta.changes === 1;
}

export async function readUsdJpy(db: D1Database) {
	return db
		.prepare(
			`SELECT rate, quote_timestamp AS quoteTimestamp, observed_at AS observedAt
		 FROM insights_latest_usd_jpy WHERE id=1 AND rate IS NOT NULL`
		)
		.first<UsdJpyQuote>();
}
