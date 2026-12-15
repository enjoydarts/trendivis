import {
	createEodhdInsightsClient,
	exchangeSessions,
	isProviderSession,
	ProviderError,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';
import { stableSecurityId } from './us-universe-runner.ts';
import { deriveUs52WeekData } from './us-52-week.ts';
import type { UsUniverseListing } from './us-universe-store.ts';
import { UsEtfBackfillStore } from './us-etf-backfill-store.ts';

type Env = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	calendarYears?: ExchangeCalendarYears;
};

export type UsEtfBackfillAdvanceResult = {
	session: string;
	done: boolean;
	shouldContinue: boolean;
	status: 'blocked' | 'running' | 'failed' | 'complete';
	completeCount?: number;
	expectedCount?: number;
	failedCount?: number;
	retryAfterSeconds?: number;
};

export type UsEtfBackfillOptions = {
	requestFetch?: typeof fetch;
	now?: number;
};

const maximumRequests = 44;
const maximumEtfsPerInvocation = 22;
// Each ETF worker opens history and split-history calls together (six requests total).
const workerCount = 3;
const retryDelaySeconds = 900;

function historyStart(session: string) {
	const date = new Date(`${session}T00:00:00Z`);
	date.setUTCFullYear(date.getUTCFullYear() - 1);
	return date.toISOString().slice(0, 10);
}

function providerErrorCode(error: unknown) {
	return error instanceof ProviderError ? error.code : 'capture_error';
}

function isSystemic(error: unknown) {
	return (
		error instanceof ProviderError &&
		(error.status === 401 ||
			error.status === 402 ||
			error.status === 403 ||
			error.status === 423 ||
			error.status === 429 ||
			(error.status !== undefined && error.status >= 500) ||
			error.code === 'authentication' ||
			error.code === 'transport_error' ||
			error.code === 'rate_limited')
	);
}

function isAuthenticationError(error: unknown) {
	return (
		error instanceof ProviderError &&
		(error.status === 401 || error.status === 403 || error.code === 'authentication')
	);
}

function providerDailyHeadroom(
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
	// Purchased extra credits are deliberately excluded from automatic backfill.
	return usage.date < today ? usage.dailyLimit : Math.max(0, usage.dailyLimit - usage.calls);
}

/**
 * Captures one frozen US ETF roster, one year of daily EOD bars and split events.
 * Each invocation makes at most 44 historical/listing requests and can be resumed
 * by the worker cron; rows are committed independently so retries skip completed ETFs.
 */
export async function advanceUsEtfBackfill(
	targetSession: string,
	env: Env,
	options: UsEtfBackfillOptions = {}
): Promise<UsEtfBackfillAdvanceResult> {
	const now = options.now ?? Date.now();
	const store = new UsEtfBackfillStore(env.DB, env.HISTORY);
	let job = await store.getLatestJob();
	const session = job?.session ?? targetSession;
	if (!isProviderSession(session))
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	const from = historyStart(session);
	const calendar = exchangeSessions('US', from, session, env.calendarYears);
	if (!calendar?.length || calendar.at(-1)?.date !== session)
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	if (job?.status === 'complete') return { ...jobResult(job), done: true, shouldContinue: false };
	if (job?.status === 'failed')
		return { ...jobResult(job), done: true, shouldContinue: false, status: 'failed' };

	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key || !env.HISTORY)
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	const apiKey = await new MarketVault(env.DB, key).read('eodhd');
	if (!apiKey) return { session, done: true, shouldContinue: false, status: 'blocked' };
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	const [policy, budgetStatus] = await Promise.all([
		budget.policy('eodhd').catch(() => null),
		budget.status('eodhd').catch(() => null)
	]);
	if (!policy || policy.daily < 1 || !budgetStatus)
		return { session, done: true, shouldContinue: false, status: 'blocked' };

	const client = createEodhdInsightsClient(apiKey, options.requestFetch, maximumRequests, {
		includeEtfs: true
	});
	let usageError: unknown;
	let usage = await client.usage().catch((error: unknown) => {
		usageError = error;
		return null;
	});
	if (isAuthenticationError(usageError))
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	let providerHeadroom = providerDailyHeadroom(usage, now);
	let localHeadroom = Math.min(budgetStatus.day.remaining, budgetStatus.month.remaining);
	let attempted = 0;
	let reservation: Awaited<ReturnType<MarketBudget['reserve']>> = null;

	if (!job) {
		if (localHeadroom < 1 || providerHeadroom < 1)
			return {
				session,
				done: false,
				shouldContinue: false,
				status: 'running',
				retryAfterSeconds: retryDelaySeconds
			};
		reservation = await budget.reserve('eodhd', 1);
		if (!reservation)
			return {
				session,
				done: false,
				shouldContinue: false,
				status: 'running',
				retryAfterSeconds: retryDelaySeconds
			};
		try {
			attempted++;
			const listings = (await client.listings())
				.filter((listing) => listing.asset === 'etf')
				.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.identity.localeCompare(b.identity));
			if (!listings.length) throw new Error('Provider returned no eligible US ETFs');
			const rosterWithAliases: UsUniverseListing[] = await Promise.all(
				listings.map(async (listing) => ({
					symbol: listing.symbol,
					name: listing.name,
					identity: listing.identity,
					securityId: await stableSecurityId(listing.identity),
					venue: listing.venue === 'Nasdaq' ? 'Nasdaq' : 'NYSE',
					asset: 'etf',
					etfVenue: listing.venue
				}))
			);
			const seen = new Set<string>();
			const roster = rosterWithAliases.filter((listing) => {
				if (seen.has(listing.securityId)) return false;
				seen.add(listing.securityId);
				return true;
			});
			await store.ensureJob(session, roster, new Date(now).toISOString(), now);
			job = await store.getLatestJob();
		} catch (error) {
			await budget.settle(reservation, attempted);
			return {
				session,
				done: false,
				shouldContinue: false,
				status: isAuthenticationError(error) ? 'blocked' : isSystemic(error) ? 'running' : 'failed',
				...(isSystemic(error) ? { retryAfterSeconds: retryDelaySeconds } : {})
			};
		}
		await budget.settle(reservation, attempted);
		reservation = null;
	}
	if (!job) return { session, done: true, shouldContinue: false, status: 'failed' };

	// The initial lookup was before roster discovery; refresh once to include that request.
	if (attempted > 0) {
		usageError = undefined;
		usage = await client.usage().catch((error: unknown) => {
			usageError = error;
			return null;
		});
		if (isAuthenticationError(usageError))
			return { ...jobResult(job), done: false, shouldContinue: false, status: 'blocked' };
	}
	providerHeadroom = providerDailyHeadroom(usage, now);
	localHeadroom = Math.min(
		budgetStatus.day.remaining - attempted,
		budgetStatus.month.remaining - attempted
	);
	const limit = Math.min(
		maximumEtfsPerInvocation,
		// Two usage lookups and (on a new job) the listing request also use request slots.
		Math.floor(Math.min(maximumRequests - attempted - 2, providerHeadroom - 2, localHeadroom) / 2)
	);
	if (limit < 1)
		return {
			...jobResult(job),
			done: false,
			shouldContinue: false,
			status: 'running',
			retryAfterSeconds: retryDelaySeconds
		};
	reservation = await budget.reserve('eodhd', limit * 2);
	if (!reservation)
		return {
			...jobResult(job),
			done: false,
			shouldContinue: false,
			status: 'running',
			retryAfterSeconds: retryDelaySeconds
		};

	const schedule = calendar.map(({ date }) => date);
	const recentFrom = schedule[Math.max(0, schedule.length - 65)]!;
	let systemError = false;
	let authenticationError = false;
	let claimedCount = 0;
	let next = 0;
	const workers = Array.from({ length: Math.min(workerCount, limit) }, async () => {
		while (next < limit && !systemError) {
			next++;
			const token = crypto.randomUUID();
			const listing = await store.claimNext(session, token, now, 600_000);
			if (!listing) return;
			claimedCount++;
			let calls = 0;
			try {
				// The two history requests run together. Client-level maxCalls bounds aggregate concurrency.
				calls = 2;
				const [history, splits] = await Promise.all([
					client.history(listing.symbol, from, session).catch((error: unknown) => {
						if (error instanceof ProviderError && error.status === 404) return [];
						throw error;
					}),
					client.splitHistory(listing.symbol, from, session)
				]);
				const bars = history.filter((bar) => schedule.includes(bar.session));
				const splitRows = splits.filter((split) => schedule.includes(split.session));
				const capture = { from, splitsFrom: from, bars, splits: splitRows };
				const yearData = deriveUs52WeekData({ session, capture, tradingSessions: schedule });
				const recentBars = bars
					.filter((bar) => bar.session >= recentFrom)
					.map((bar) => ({
						date: bar.session,
						close: bar.close,
						volume: bar.volume,
						...(bar.open !== undefined && bar.high !== undefined && bar.low !== undefined
							? { open: bar.open, high: bar.high, low: bar.low }
							: {})
					}));
				const rawBytes = new TextEncoder().encode(
					JSON.stringify({
						symbol: listing.symbol,
						from,
						to: session,
						bars,
						splits: splitRows
					})
				);
				await store.completeSymbol(
					session,
					token,
					listing.securityId,
					{
						recentRows: {
							bars: recentBars,
							splits: splitRows.filter((split) => split.session >= recentFrom),
							high52Week: yearData.high52Week
						},
						rawBytes,
						hasData: bars.length > 0
					},
					now
				);
			} catch (error) {
				const systemic = isSystemic(error);
				await store.failSymbol(
					session,
					token,
					listing.securityId,
					providerErrorCode(error),
					systemic || listing.attempts < 4,
					now
				);
				if (systemic && !isAuthenticationError(error)) {
					// Pause the whole remaining queue after provider-wide throttling/outages.
					await env.DB.prepare(
						`UPDATE insights_us_etf_backfill_symbols SET retry_after=MAX(COALESCE(retry_after,0),?)
						 WHERE session_date=? AND status='queued'`
					)
						.bind(now + retryDelaySeconds * 1000, session)
						.run();
				}
				if (isAuthenticationError(error)) authenticationError = true;
				if (systemic) systemError = true;
			} finally {
				attempted += calls;
			}
		}
	});
	await Promise.all(workers);
	await budget.settle(reservation, Math.min(attempted, reservation.cap));
	const progress = await store.getLatestJob();
	if (!progress) return { session, done: true, shouldContinue: false, status: 'failed' };
	const done = progress.status === 'complete';
	return {
		...jobResult(progress),
		done,
		...(authenticationError ? { status: 'blocked' as const } : {}),
		shouldContinue: !done && !systemError && claimedCount > 0,
		...(systemError ? { retryAfterSeconds: retryDelaySeconds } : {})
	};
}

function jobResult(job: {
	session: string;
	status: 'running' | 'failed' | 'complete';
	completeCount: number;
	expectedCount: number;
	failedCount: number;
}): UsEtfBackfillAdvanceResult {
	return {
		session: job.session,
		status: job.status,
		completeCount: job.completeCount,
		expectedCount: job.expectedCount,
		failedCount: job.failedCount,
		done: job.status === 'complete',
		shouldContinue: job.status === 'running'
	};
}
