import {
	createEodhdInsightsClient,
	exchangeSessions,
	isProviderSession,
	ProviderError
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';
import { publishFreeUsInsights } from './us-free-publish.ts';
import { claimUsPublication, releaseUsPublication } from './us-publish-attempt.ts';
import { buildUsInsightsSnapshot } from './us-snapshot.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';

type Env = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	INSIGHTS_EODHD_MODE?: string;
};

export function publishConfiguredUsInsights(env: Env, session: string) {
	return env.INSIGHTS_EODHD_MODE === 'bulk'
		? publishLatestUsInsights(env, session)
		: publishFreeUsInsights(env, session);
}

const errorCooldownMs = 15 * 60_000;
const providerLockCooldownMs = 6 * 60 * 60_000;
const reservationUnits = 2 + 3 * 100;

function utcDate(now: number) {
	return new Date(now).toISOString().slice(0, 10);
}

function previousSession(session: string) {
	if (!isProviderSession(session)) return null;
	const days = exchangeSessions(
		'US',
		utcDate(Date.parse(`${session}T00:00:00Z`) - 14 * 86_400_000),
		session
	);
	if (!days || days.at(-1)?.date !== session || days.length < 2) return null;
	return days.at(-2)!.date;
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

/** Fetch the latest eligible EODHD roster and publish its current-session US insights. */
export async function publishLatestUsInsights(
	env: Env,
	session: string,
	requestFetch: typeof fetch = globalThis.fetch
): Promise<boolean> {
	const store = new InsightsSnapshotStore(env.DB, env.HISTORY);
	const latest = await store.getLatestSummary('US');
	const previous = previousSession(session);
	if (!previous || (latest?.session && latest.session >= session)) return false;
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key) return false;
	const apiKey = await new MarketVault(env.DB, key).read('eodhd');
	if (!apiKey) return false;
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	let reservation: Awaited<ReturnType<MarketBudget['reserve']>> = null;
	let claimToken: string | null = null;
	let used = 0;
	let published = false;
	let cooldown = errorCooldownMs;
	try {
		reservation = await budget.reserve('eodhd', reservationUnits);
		if (!reservation) return false;
		claimToken = await claimUsPublication(env.DB, session, Date.now());
		if (!claimToken) return false;
		const client = createEodhdInsightsClient(apiKey, requestFetch);
		used = 1;
		const listings = await client.listings();
		const eligible = listings.filter((item) => item.venue === 'NYSE' || item.venue === 'Nasdaq');
		if (!eligible.length || eligible.length > 8_000) throw new Error('Invalid EODHD roster');
		used = 101;
		const current = await client.prices(session);
		used = 201;
		const priorPrices = await client.prices(previous);
		used = 301;
		const splits = await client.splits(session);
		used = 302;
		let usdJpy: number | null = null;
		try {
			usdJpy = await client.usdJpy(session);
		} catch {
			// FX is optional; preserve verified equity data if this endpoint is unavailable.
		}
		const cutoff = new Date().toISOString();
		const securityIds = await Promise.all(eligible.map((item) => stableId(item.identity)));
		const priceRows = eligible.map(({ symbol }, index) => ({
			securityId: securityIds[index],
			bars: [
				[previous, priorPrices.get(symbol)?.close ?? null, priorPrices.get(symbol)?.volume ?? null],
				[session, current.get(symbol)?.close ?? null, current.get(symbol)?.volume ?? null]
			],
			splitsFrom: previous,
			splits: splits.has(symbol) ? [{ session, priceFactor: splits.get(symbol)! }] : []
		}));
		const snapshot = await buildUsInsightsSnapshot({
			version: 1,
			session,
			historyFrom: previous,
			cutoff,
			listings: eligible.map((item, index) => ({
				securityId: securityIds[index],
				symbol: item.symbol,
				name: item.name,
				venue: item.venue,
				currency: 'USD',
				product: 'common_stock'
			})),
			prices: priceRows,
			fx:
				typeof usdJpy === 'number' && Number.isFinite(usdJpy) && usdJpy > 0
					? {
							pair: 'USDJPY',
							rate: usdJpy,
							date: session,
							observedAt: cutoff,
							revisionId: `eodhd-usdjpy-${session}-${(await digestHex(String(usdJpy))).slice(0, 16)}`
						}
					: null
		});
		const result = await store.publish(snapshot);
		published = true;
		return result.isLatest;
	} catch (cause) {
		if (cause instanceof ProviderError && cause.status === 423) cooldown = providerLockCooldownMs;
		throw cause;
	} finally {
		try {
			if (reservation) await budget.settle(reservation, used);
		} finally {
			if (claimToken)
				await releaseUsPublication(env.DB, session, claimToken, Date.now(), published, cooldown);
		}
	}
}
