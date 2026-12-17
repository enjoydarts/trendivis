import {
	fetchDailyMarketIndices,
	ProviderError,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import {
	jquantsPacingLimit,
	MarketBudget,
	marketBudgetLimits,
	type MarketBudgetConfig
} from './market-budget.ts';
import { runBudgetedMarketRequest } from './market-budget-request.ts';
import { MarketIndexStore } from './market-index-store.ts';
import { MarketIndexPreparedStore } from './market-index-prepared.ts';
import { syncNativeSoxIndex } from './market-index-sox.ts';
import { scheduledScanDate } from './market-scan-schedule.ts';
import { loadMarketVaultKey, MarketVault, type MarketVaultProvider } from './market-vault.ts';

export type MarketIndexEnv = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY?: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	MARKET_BACKFILL_MODE?: string;
	MARKET_TOPIX_MODE?: string;
	MARKET_JQUANTS_INDEX_ENABLED?: string;
	calendarYears?: ExchangeCalendarYears;
};

const hour = 60 * 60 * 1_000;
const day = 24 * hour;
const maxJquantsPages = 5;
const eodhdBulkCredits = 100;

export function dailyIndexTargets(scheduledAt: number, calendarYears?: ExchangeCalendarYears) {
	const tick = new Date(scheduledAt);
	// The recovery Cron is already installed. Try hourly after the ordinary
	// publication windows, including Sunday for markets open on that day.
	if (tick.getUTCMinutes() !== 0 || ![10, 11, 12].includes(tick.getUTCHours())) return [];
	const date = new Date(scheduledAt - day).toISOString().slice(0, 10);
	const targets: { provider: MarketVaultProvider; date: string }[] = [{ provider: 'eodhd', date }];
	const jpDate = new Date(scheduledAt + 9 * hour).toISOString().slice(0, 10);
	if (scheduledScanDate('JP', scheduledAt, calendarYears) === jpDate)
		targets.push({ provider: 'jquants', date: jpDate });
	return targets;
}

async function fetchIndexBatch(
	provider: MarketVaultProvider,
	key: string,
	date: string,
	budget: MarketBudget,
	requestFetch: typeof fetch,
	now: () => Date
) {
	if (provider === 'jquants') {
		return runBudgetedMarketRequest(
			budget,
			{ provider, maxCalls: maxJquantsPages },
			requestFetch,
			(meteredFetch) => fetchDailyMarketIndices(provider, key, date, meteredFetch, maxJquantsPages),
			now
		);
	}

	// One INDX bulk HTTP request consumes 100 EODHD credits even if it fails.
	const reservation = await budget.reserve(provider, eodhdBulkCredits, now());
	if (!reservation) return null;
	let attempted = false;
	const meteredFetch: typeof fetch = (input, init) => {
		if (attempted || now().toISOString().slice(0, 10) !== reservation.day)
			throw new Error('No active INDX bulk reservation');
		attempted = true;
		return requestFetch(input, init);
	};
	try {
		return await fetchDailyMarketIndices(provider, key, date, meteredFetch, 1);
	} finally {
		await budget.settle(reservation, attempted ? eodhdBulkCredits : 0);
	}
}

export async function captureMarketIndexDate(
	env: MarketIndexEnv,
	provider: MarketVaultProvider,
	date: string,
	{ requestFetch = globalThis.fetch, now = () => new Date(), backfill = false } = {}
): Promise<'saved' | 'existing' | 'empty' | 'retry'> {
	if (!env.HISTORY) return 'retry';
	const store = new MarketIndexStore(env.DB, env.HISTORY);
	let token: string | null = null;
	let outcome: 'empty' | 'retry' = 'retry';
	try {
		token = await store.claim(provider, date, now().getTime());
		if (!token) return (await store.completed(provider, date)) ? 'existing' : 'retry';
		const vaultKey = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
		const apiKey = vaultKey ? await new MarketVault(env.DB, vaultKey).read(provider) : null;
		if (apiKey) {
			const budget = new MarketBudget(env.DB, marketBudgetLimits(env), {
				requirePolicy: true,
				jquantsRequestsPerMinute: jquantsPacingLimit(
					env.MARKET_BACKFILL_MODE,
					env.MARKET_TOPIX_MODE
				),
				jquantsHeadroom: backfill ? { daily: 30, monthly: 100 } : undefined
			});
			const batch = await fetchIndexBatch(provider, apiKey, date, budget, requestFetch, now);
			if (batch && !(batch instanceof Response) && batch.complete) {
				if (!batch.rows.length) outcome = 'empty';
				else if (await store.save(provider, date, token, batch.rows, now().getTime())) {
					console.info({
						event: 'market_index_batch_saved',
						provider,
						date,
						rows: batch.rows.length,
						backfill
					});
					return 'saved';
				}
			}
			if (outcome !== 'empty' || !backfill)
				console.warn({ event: 'market_index_batch_unavailable', provider, date, backfill });
		}
	} catch (error) {
		console.warn({
			event: 'market_index_batch_failed',
			provider,
			date,
			backfill,
			code: error instanceof ProviderError ? error.code : 'internal',
			status: error instanceof ProviderError ? error.status : undefined
		});
	}
	if (token) {
		const time = now().getTime();
		const retryAt = backfill ? time + 60_000 : (Math.floor(time / hour) + 1) * hour;
		await store
			.defer(provider, date, token, retryAt, time)
			.catch(() => console.warn({ event: 'market_index_retry_not_saved', provider, date }));
	}
	return outcome;
}

export async function collectDailyMarketIndices(
	env: MarketIndexEnv,
	scheduledAt: number,
	requestFetch: typeof fetch = globalThis.fetch,
	now: () => Date = () => new Date()
) {
	await Promise.all(
		dailyIndexTargets(scheduledAt, env.calendarYears)
			.filter(
				({ provider }) => provider !== 'jquants' || env.MARKET_JQUANTS_INDEX_ENABLED !== 'disabled'
			)
			.map(async ({ provider, date }) => {
				const outcome = await captureMarketIndexDate(env, provider, date, {
					requestFetch,
					now
				});
				if (outcome !== 'saved' && outcome !== 'existing') return;
				if (env.HISTORY) {
					try {
						const prepared = await new MarketIndexPreparedStore(env.DB, env.HISTORY).prepareMonth(
							provider,
							date.slice(0, 7)
						);
						console.info({
							event: 'market_index_month_prepared',
							provider,
							month: date.slice(0, 7),
							...prepared
						});
					} catch (error) {
						console.warn({
							event: 'market_index_month_prepare_failed',
							provider,
							month: date.slice(0, 7),
							error: error instanceof Error ? error.message : 'internal'
						});
					}
				}
				if (provider !== 'eodhd') return;
				try {
					const projection = await syncNativeSoxIndex(
						{ DB: env.DB, HISTORY: env.HISTORY },
						date,
						'day'
					);
					if (projection)
						console.info({
							event: 'market_index_native_sox_projected',
							date,
							stored: projection.stored
						});
				} catch (error) {
					console.warn({
						event: 'market_index_native_sox_projection_failed',
						date,
						error: error instanceof Error ? error.message : 'internal'
					});
				}
			})
	);
}
