import {
	createEodhdInsightsClient,
	exchangeSessions,
	isProviderSession,
	ProviderError,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';
import { UsBulkHistoryStore } from './us-bulk-history-store.ts';
import {
	UsUniverseStore,
	type UsUniverseCompletion,
	type UsUniverseListing
} from './us-universe-store.ts';
import { deriveUs52WeekData } from './us-52-week.ts';

export type UsBulkHistoryEnv = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	INSIGHTS_EODHD_MODE?: string;
	INSIGHTS_US_BATCH_SIZE?: string | number;
	calendarYears?: ExchangeCalendarYears;
};

export type UsBulkHistoryAdvanceResult = {
	session: string;
	done: boolean;
	shouldContinue: boolean;
	retryAfterSeconds?: number;
	status: 'blocked' | 'running' | 'failed' | 'complete';
	completeCount?: number;
	expectedCount?: number;
};

type StableSecurityId = (identity: string) => Promise<string>;

const maxDailyCredits = 201;
const maximumMaterializeBatch = 10;
const defaultMaterializeBatch = 8;
const retryDelaySeconds = 900;
const nextSliceDelaySeconds = 1;
function oneYearAgo(session: string) {
	const date = new Date(`${session}T00:00:00Z`);
	date.setUTCFullYear(date.getUTCFullYear() - 1);
	return date.toISOString().slice(0, 10);
}

function batchSize(value: UsBulkHistoryEnv['INSIGHTS_US_BATCH_SIZE']) {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^\d+$/.test(value)
				? Number(value)
				: defaultMaterializeBatch;
	return Number.isSafeInteger(parsed)
		? Math.max(1, Math.min(maximumMaterializeBatch, parsed))
		: defaultMaterializeBatch;
}

function resultFromJob(
	job: Awaited<ReturnType<UsUniverseStore['getJob']>>
): UsBulkHistoryAdvanceResult {
	return {
		session: job?.session ?? '',
		done: job?.status === 'complete',
		shouldContinue: job?.status === 'running',
		status: job?.status ?? 'failed',
		completeCount: job?.completeCount,
		expectedCount: job?.expectedCount
	};
}

/** True when this anchor was created by the resumable bulk-history workflow. */
export async function hasUsBulkHistoryPlan(db: D1Database, anchor: string) {
	if (!isProviderSession(anchor)) return false;
	return (await new UsBulkHistoryStore(db).getPlan(anchor)) !== null;
}

/** A crash after creating the canonical universe job but before its plan marker is safe to resume. */
export async function isPristineUsInitialJob(db: D1Database, anchor: string) {
	if (!isProviderSession(anchor)) return false;
	const result = await db
		.prepare(
			`SELECT COUNT(*) AS total,
			SUM(CASE WHEN status='queued' AND attempts=0 THEN 1 ELSE 0 END) AS pristine
			FROM insights_us_universe_symbols WHERE session_date=?`
		)
		.bind(anchor)
		.first<{ total: number; pristine: number | null }>();
	return Boolean(result?.total && result.total === result.pristine);
}

async function captureAnchorFx(
	anchor: string,
	client: ReturnType<typeof createEodhdInsightsClient>,
	budget: MarketBudget,
	store: UsUniverseStore,
	now: number
) {
	if (await store.getFx(anchor)) return;
	const usage = await client.usage().catch((cause: unknown) => {
		console.warn('US bulk history FX quota could not be checked', {
			code: providerCode(cause),
			status: cause instanceof ProviderError ? cause.status : undefined
		});
		return null;
	});
	if (ordinaryProviderHeadroom(usage, now) < 1) return;
	const reservation = await budget.reserve('eodhd', 1);
	if (!reservation) return;
	let attempted = 0;
	try {
		attempted = 1;
		const rate = await client.usdJpy(anchor);
		if (rate !== null && Number.isFinite(rate) && rate > 0) {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(rate)));
			const revision = Array.from(new Uint8Array(digest), (part) =>
				part.toString(16).padStart(2, '0')
			)
				.join('')
				.slice(0, 16);
			await store.setFx(
				anchor,
				{
					date: anchor,
					rate,
					observedAt: new Date(now).toISOString(),
					revisionId: `eodhd-usdjpy-${anchor}-${revision}`
				},
				now
			);
		}
	} catch (cause) {
		console.warn('US bulk history FX capture failed', {
			code: providerCode(cause),
			status: cause instanceof ProviderError ? cause.status : undefined
		});
	} finally {
		await budget.settle(reservation, attempted);
	}
}

function ordinaryProviderHeadroom(
	usage: Awaited<ReturnType<ReturnType<typeof createEodhdInsightsClient>['usage']>>,
	now: number
) {
	if (
		!usage ||
		!isProviderSession(usage.date) ||
		!Number.isSafeInteger(usage.dailyLimit) ||
		!Number.isSafeInteger(usage.calls)
	)
		return 0;
	const today = new Date(now).toISOString().slice(0, 10);
	if (usage.date > today) return 0;
	// Purchased extra credits are deliberately excluded from the unattended bootstrap.
	return usage.date < today ? usage.dailyLimit : Math.max(0, usage.dailyLimit - usage.calls);
}

function providerCode(cause: unknown) {
	return cause instanceof ProviderError ? cause.code : 'capture_error';
}

function retryResult(
	session: string,
	job?: Awaited<ReturnType<UsUniverseStore['getJob']>>
): UsBulkHistoryAdvanceResult {
	return {
		session,
		done: false,
		shouldContinue: false,
		retryAfterSeconds: retryDelaySeconds,
		status: 'running',
		completeCount: job?.completeCount,
		expectedCount: job?.expectedCount
	};
}

/**
 * Capture an empty US archive by date-scoped EODHD bulk calls. Each queue slice
 * stores one historical session, then materializes bounded per-symbol raw
 * captures into the existing archive so current charts and publishers can read it.
 */
export async function advanceUsBulkHistory(
	targetSession: string,
	env: UsBulkHistoryEnv,
	{
		stableSecurityId,
		initialJob,
		requestFetch = globalThis.fetch,
		now = Date.now()
	}: {
		stableSecurityId: StableSecurityId;
		initialJob?: Awaited<ReturnType<UsUniverseStore['getJob']>>;
		requestFetch?: typeof fetch;
		now?: number;
	}
): Promise<UsBulkHistoryAdvanceResult> {
	if (!isProviderSession(targetSession) || env.INSIGHTS_EODHD_MODE !== 'bulk' || !env.HISTORY)
		return { session: targetSession, done: true, shouldContinue: false, status: 'blocked' };

	const historyStore = new UsBulkHistoryStore(env.DB);
	const anchor = targetSession;
	const sessions = exchangeSessions('US', oneYearAgo(anchor), anchor, env.calendarYears)?.map(
		({ date }) => date
	);
	if (!sessions?.length || sessions.at(-1) !== anchor)
		return { session: anchor, done: true, shouldContinue: false, status: 'blocked' };

	const vaultKey = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!vaultKey) return { session: anchor, done: true, shouldContinue: false, status: 'blocked' };
	const apiKey = await new MarketVault(env.DB, vaultKey).read('eodhd');
	if (!apiKey) return { session: anchor, done: true, shouldContinue: false, status: 'blocked' };

	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	const policy = await budget.policy('eodhd').catch(() => null);
	const budgetStatus = await budget.status('eodhd').catch(() => null);
	if (
		!policy ||
		policy.daily < maxDailyCredits ||
		policy.monthly < maxDailyCredits ||
		!budgetStatus
	)
		return { session: anchor, done: true, shouldContinue: false, status: 'blocked' };

	const client = createEodhdInsightsClient(apiKey, requestFetch, maxDailyCredits, {
		includeEtfs: true
	});
	const universe = new UsUniverseStore(env.DB, env.HISTORY);
	let plan: Awaited<ReturnType<UsBulkHistoryStore['getPlan']>>;
	try {
		plan = await historyStore.getPlan(anchor);
	} catch (cause) {
		console.warn('US bulk history plan could not be read', { code: providerCode(cause) });
		return retryResult(anchor);
	}
	let frozenRoster: UsUniverseListing[] = [];
	if (!plan) {
		try {
			const existing = await universe.getJob(anchor);
			if (existing) {
				if (!(await isPristineUsInitialJob(env.DB, anchor))) {
					return {
						...resultFromJob(existing),
						done: existing.status !== 'running',
						shouldContinue: false
					};
				}
				frozenRoster = await universe.getRoster(anchor);
			} else {
				const usage = await client.usage().catch((cause: unknown) => {
					console.warn('US bulk history quota could not be checked', {
						code: providerCode(cause),
						status: cause instanceof ProviderError ? cause.status : undefined
					});
					return null;
				});
				if (ordinaryProviderHeadroom(usage, now) < 1) return retryResult(anchor);
				const listingReservation = await budget.reserve('eodhd', 1);
				if (!listingReservation) return retryResult(anchor);
				let listingCalls = 0;
				try {
					listingCalls = 1;
					const listings = await client.listings();
					if (!listings.length) throw new Error('Provider returned no eligible US listings');
					frozenRoster = await Promise.all(
						listings.map(
							async (item) =>
								({
									symbol: item.symbol,
									name: item.name,
									identity: item.identity,
									securityId: await stableSecurityId(item.identity),
									venue: item.venue === 'Nasdaq' ? ('Nasdaq' as const) : ('NYSE' as const),
									asset: item.asset,
									...(item.asset === 'etf' ? { etfVenue: item.venue } : {})
								}) satisfies UsUniverseListing
						)
					);
				} finally {
					await budget.settle(listingReservation, listingCalls);
				}
			}
			if (!frozenRoster.length) throw new Error('Frozen US universe roster is empty');
			if (!existing)
				await universe.ensureJob(anchor, frozenRoster, new Date(now).toISOString(), now);
			plan = await historyStore.ensurePlan(anchor);
		} catch (cause) {
			console.warn('US bulk history plan could not be initialized', {
				code: providerCode(cause),
				status: cause instanceof ProviderError ? cause.status : undefined
			});
			return retryResult(anchor);
		}
	}
	if (!plan) return retryResult(anchor);

	let pendingDate: string | null;
	try {
		pendingDate = await historyStore.nextPendingDate(anchor, sessions);
	} catch (cause) {
		console.warn('US bulk history progress could not be read', { code: providerCode(cause) });
		return retryResult(anchor);
	}
	if (pendingDate) {
		const usage = await client.usage().catch((cause: unknown) => {
			console.warn('US bulk history quota could not be checked', {
				code: providerCode(cause),
				status: cause instanceof ProviderError ? cause.status : undefined
			});
			return null;
		});
		const providerHeadroom = ordinaryProviderHeadroom(usage, now);
		const localHeadroom = Math.min(budgetStatus.day.remaining, budgetStatus.month.remaining);
		if (providerHeadroom < maxDailyCredits || localHeadroom < maxDailyCredits)
			return retryResult(anchor);
		const reservation = await budget.reserve('eodhd', maxDailyCredits);
		if (!reservation) return retryResult(anchor);
		const attempted = maxDailyCredits;
		try {
			const [priceResult, splitResult] = await Promise.allSettled([
				client.prices(pendingDate),
				client.splits(pendingDate)
			]);
			if (priceResult.status === 'rejected') throw priceResult.reason;
			if (splitResult.status === 'rejected') throw splitResult.reason;
			const prices = priceResult.value;
			const splits = splitResult.value;
			if (!prices.size) throw new Error('US bulk daily prices are not ready');
			await historyStore.saveDay(anchor, pendingDate, prices, splits);
		} catch (cause) {
			console.warn('US bulk historical day could not be captured', {
				session: pendingDate,
				code: providerCode(cause),
				status: cause instanceof ProviderError ? cause.status : undefined
			});
			await budget.settle(reservation, attempted);
			return retryResult(anchor);
		}
		await budget.settle(reservation, attempted);
		return {
			session: anchor,
			done: false,
			shouldContinue: true,
			retryAfterSeconds: nextSliceDelaySeconds,
			status: 'running'
		};
	}

	let job = initialJob?.session === anchor ? initialJob : await universe.getJob(anchor);
	if (job?.status === 'complete')
		return { ...resultFromJob(job), done: true, shouldContinue: false };
	if (job?.status === 'failed') return { ...resultFromJob(job), done: true, shouldContinue: false };
	if (!job) return { session: anchor, done: true, shouldContinue: false, status: 'failed' };

	const expectedSessions = new Set(sessions);
	const recentFrom = sessions[Math.max(0, sessions.length - 65)]!;
	const captures: UsUniverseCompletion[] = [];
	for (let i = 0; i < batchSize(env.INSIGHTS_US_BATCH_SIZE); i++) {
		const token = crypto.randomUUID();
		const listing = await universe.claimNext(anchor, token, now, 600_000);
		if (!listing) break;
		try {
			const captured = await historyStore.readSymbol(anchor, listing.symbol);
			const bars = captured.bars.filter(
				(bar) => expectedSessions.has(bar.session) && bar.session <= anchor
			);
			const splits = captured.splits.filter(
				(split) => split.session >= sessions[0]! && split.session <= anchor
			);
			const high52Week = deriveUs52WeekData({
				session: anchor,
				capture: { from: sessions[0]!, splitsFrom: sessions[0]!, bars, splits },
				tradingSessions: sessions
			}).high52Week;
			const rawBytes = new TextEncoder().encode(
				JSON.stringify({ symbol: listing.symbol, from: sessions[0], to: anchor, bars, splits })
			);
			captures.push({
				listing,
				token,
				recentRows: {
					high52Week,
					bars: bars
						.filter(({ session }) => session >= recentFrom)
						.map(({ session, close, volume, open, high, low }) => ({
							date: session,
							close,
							volume,
							...(open !== undefined && high !== undefined && low !== undefined
								? { open, high, low }
								: {})
						})),
					splits: splits.filter(({ session }) => session >= recentFrom)
				},
				rawBytes,
				hasData: bars.some(({ session }) => session === anchor)
			});
		} catch (cause) {
			await universe.failSymbol(anchor, token, listing.symbol, providerCode(cause), true, now);
		}
	}
	if (captures.length) {
		try {
			await universe.completeBatch(anchor, captures, now);
		} catch (cause) {
			for (const { listing, token } of captures)
				await universe.failSymbol(anchor, token, listing.symbol, providerCode(cause), true, now);
		}
	}
	job = await universe.getJob(anchor);
	if (job?.status === 'complete') {
		await historyStore.completePlan(anchor);
		await captureAnchorFx(anchor, client, budget, universe, now);
	}
	const claimedCount = captures.length;
	return {
		session: anchor,
		done: job?.status === 'complete',
		shouldContinue: job?.status === 'running' && claimedCount > 0,
		status: job?.status ?? 'failed',
		...(job?.status === 'running' && claimedCount === 0
			? { retryAfterSeconds: retryDelaySeconds }
			: {}),
		completeCount: job?.completeCount,
		expectedCount: job?.expectedCount
	};
}
