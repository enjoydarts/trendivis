import {
	createEodhdInsightsClient,
	exchangeSessions,
	isProviderSession,
	ProviderError
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';
import { MarketWatchlistStore } from '../market-watchlist.ts';
import { buildUsInsightsSnapshot } from './us-snapshot.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';
import { claimUsPublication, releaseUsPublication } from './us-publish-attempt.ts';

type Env = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
};

const errorCooldownMs = 15 * 60_000;
const providerLockCooldownMs = 6 * 60 * 60_000;
const dailyAppCap = 50;
const conservativeProviderLimit = 20;
const starterSymbols = [
	'AAPL',
	'MSFT',
	'NVDA',
	'KO',
	'AMZN',
	'GOOGL',
	'META',
	'JPM',
	'WMT',
	'COST',
	'DIS',
	'XOM'
];

function utcDate(now: number) {
	return new Date(now).toISOString().slice(0, 10);
}

async function stableId(identity: string) {
	if (/^[A-Za-z0-9._-]{1,64}$/.test(identity)) return identity;
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
	return `eodhd-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
		.join('')
		.slice(0, 48)}`;
}

async function digestHex(value: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function providerQuota(error: unknown) {
	return error instanceof ProviderError && (error.status === 402 || error.status === 429);
}

/** Publishes a small, date-verified US capture using only the provider's free allowance. */
export async function publishFreeUsInsights(
	env: Env,
	session: string,
	requestFetch: typeof fetch = globalThis.fetch
): Promise<boolean> {
	if (!isProviderSession(session)) return false;
	const back = new Date(Date.parse(`${session}T00:00:00Z`) - 110 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const schedule = exchangeSessions('US', back, session);
	if (!schedule || !schedule.length || schedule.at(-1)?.date !== session) return false;
	const store = new InsightsSnapshotStore(env.DB, env.HISTORY);
	const latest = await store.getLatestSummary('US');
	if (latest?.session && latest.session >= session) return false;
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key) return false;
	const apiKey = await new MarketVault(env.DB, key).read('eodhd');
	if (!apiKey) return false;
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	const policy = await budget.policy('eodhd').catch(() => null);
	if (!policy || policy.daily < 1) return false;
	const status = await budget.status('eodhd').catch(() => null);
	if (!status) return false;
	const available = Math.min(dailyAppCap, status.day.remaining, status.month.remaining);
	if (available < 3) return false;
	let reservation: Awaited<ReturnType<MarketBudget['reserve']>> = null;
	let claimToken: string | null = null;
	let attempts = 0;
	let published = false;
	let cooldown = errorCooldownMs;
	try {
		reservation = await budget.reserve('eodhd', available);
		if (!reservation) return false;
		const client = createEodhdInsightsClient(apiKey, requestFetch, dailyAppCap + 1);
		// usage() reads the provider's free counter, so it does not consume an app market-data unit.
		const usage = await client.usage().catch(() => null);
		const today = utcDate(Date.now());
		const usageValid =
			usage &&
			isProviderSession(usage.date) &&
			Number.isSafeInteger(usage.dailyLimit) &&
			usage.dailyLimit >= 0 &&
			Number.isSafeInteger(usage.calls) &&
			usage.calls >= 0 &&
			Number.isSafeInteger(usage.extraLimit) &&
			usage.extraLimit >= 0;
		const providerRemaining = usageValid
			? Math.max(
					0,
					usage.dailyLimit -
						(usage.date < today ? 0 : usage.date === today ? usage.calls : usage.dailyLimit)
				) + usage.extraLimit
			: Math.max(0, conservativeProviderLimit - status.day.committed - status.day.reserved);
		const cap = Math.min(available, providerRemaining);
		if (cap < 3) return false;
		claimToken = await claimUsPublication(env.DB, session, Date.now());
		if (!claimToken) return false;
		attempts = 1;
		const listings = await client.listings();
		const listed = new Map(
			listings
				.filter((item) => item.venue === 'NYSE' || item.venue === 'Nasdaq')
				.map((item) => [item.symbol.toUpperCase(), item])
		);
		const watchlist = await new MarketWatchlistStore(env.DB)
			.list({ enabledOnly: true })
			.catch(() => []);
		const watchSymbols = watchlist
			.filter((item) => item.provider === 'eodhd')
			.map(({ symbol }) => symbol.toUpperCase());
		const importedRows = await env.DB.prepare(
			`SELECT symbol FROM market_instruments WHERE market = 'US' AND provider = 'eodhd' ORDER BY observed_at DESC LIMIT 1000`
		)
			.all<{ symbol: string }>()
			.catch(() => ({ results: [] }));
		const importedSymbols = importedRows.results.map(({ symbol }) => symbol.toUpperCase());
		const configured = [...new Set([...watchSymbols, ...importedSymbols])];
		const resolve = (symbols: string[]) =>
			symbols
				.map((symbol) => listed.get(symbol))
				.filter((item): item is NonNullable<typeof item> => Boolean(item));
		const candidates = resolve(configured);
		const selected = candidates.length
			? candidates
			: resolve(
					starterSymbols.slice(0, cap > conservativeProviderLimit ? starterSymbols.length : 4)
				);
		const unique = [...new Map(selected.map((item) => [item.symbol.toUpperCase(), item])).values()];
		if (!unique.length)
			throw new Error(
				'No configured symbols were confirmed as listed NYSE/Nasdaq USD common stocks'
			);
		const historyFrom = schedule[Math.max(0, schedule.length - 65)]!.date;
		const usable = Math.min(unique.length, Math.floor((cap - 1) / 2));
		const chosen = unique.slice(0, usable);
		const ids = await Promise.all(chosen.map((item) => stableId(item.identity)));
		const listingsForSnapshot = [];
		const prices = [];
		let quotaExhausted = false;
		for (let i = 0; i < chosen.length; i++) {
			const item = chosen[i]!;
			let bars: { session: string; close: number; volume: number }[] = [];
			let splits: { session: string; priceFactor: number }[] = [];
			let splitVerified = false;
			try {
				attempts++;
				bars = await client.history(item.symbol, historyFrom, session);
			} catch (error) {
				if (providerQuota(error)) {
					quotaExhausted = true;
					break;
				}
			}
			const validBars = bars.filter(({ session: date }) =>
				schedule.some((day) => day.date === date)
			);
			if (!validBars.some(({ session: date }) => date === session)) {
				if (quotaExhausted) break;
				else continue;
			}
			try {
				attempts++;
				splits = await client.splitHistory(item.symbol, historyFrom, session);
				splitVerified = true;
			} catch (error) {
				if (providerQuota(error)) {
					quotaExhausted = true;
				}
			}
			listingsForSnapshot.push({
				securityId: ids[i]!,
				symbol: item.symbol,
				name: item.name,
				venue: item.venue,
				currency: 'USD',
				product: 'common_stock'
			});
			prices.push({
				securityId: ids[i]!,
				bars: validBars.map(({ session: date, close, volume }) => [date, close, volume]),
				...(splitVerified ? { splitsFrom: historyFrom } : {}),
				splits: splitVerified
					? splits.filter(({ session: date }) => schedule.some((day) => day.date === date))
					: []
			});
			if (quotaExhausted) break;
		}
		if (!listingsForSnapshot.length) return false;
		let fx: number | null = null;
		if (!quotaExhausted && attempts < cap) {
			try {
				attempts++;
				fx = await client.usdJpy(session);
			} catch (error) {
				if (providerQuota(error)) quotaExhausted = true;
			}
		}
		const cutoff = new Date().toISOString();
		const snapshot = await buildUsInsightsSnapshot({
			version: 1,
			session,
			historyFrom,
			cutoff,
			listings: listingsForSnapshot,
			prices,
			fx:
				typeof fx === 'number' && Number.isFinite(fx) && fx > 0
					? {
							pair: 'USDJPY',
							rate: fx,
							date: session,
							observedAt: cutoff,
							revisionId: `eodhd-usdjpy-${session}-${(await digestHex(String(fx))).slice(0, 16)}`
						}
					: null
		});
		await store.publish(snapshot);
		published = true;
		return true;
	} catch (cause) {
		if (cause instanceof ProviderError && cause.status === 423) cooldown = providerLockCooldownMs;
		throw cause;
	} finally {
		try {
			if (reservation) await budget.settle(reservation, Math.min(attempts, reservation.cap));
		} finally {
			if (claimToken)
				await releaseUsPublication(
					env.DB,
					session,
					claimToken,
					Date.now(),
					published,
					cooldown,
					Number(attempts > 0)
				);
		}
	}
}
