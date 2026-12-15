import {
	createEodhdInsightsClient,
	exchangeSessions,
	isProviderSession,
	ProviderError,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from '../market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '../market-vault.ts';
import { UsUniverseStore, type UsUniverseListing } from './us-universe-store.ts';
import { captureUsUniverseSymbol } from './us-universe-daily.ts';
import { deriveUs52WeekData } from './us-52-week.ts';
import {
	advanceUsBulkHistory,
	hasUsBulkHistoryPlan,
	isPristineUsInitialJob
} from './us-bulk-history-runner.ts';

type Env = MarketBudgetConfig & {
	DB: D1Database;
	HISTORY: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	INSIGHTS_US_BATCH_SIZE?: string | number;
	INSIGHTS_EODHD_MODE?: string;
	INSIGHTS_US_BULK_HISTORY_MODE?: string;
	calendarYears?: ExchangeCalendarYears;
};

export type UsUniverseAdvanceResult = {
	session: string;
	done: boolean;
	shouldContinue: boolean;
	retryAfterSeconds?: number;
	status: 'blocked' | 'running' | 'failed' | 'complete';
	completeCount?: number;
	expectedCount?: number;
};

const defaultBatchSize = 8;
const maximumBatchSize = 10;
const retryDelaySeconds = 900;
const conservativeProviderLimit = 20;
// EODHD's end-of-day bulk delivery can lag the exchange close. Allow retries
// through a three-hour delivery window, then accept available data so genuine
// missing quotes never hold a session open indefinitely.
const bulkDeliveryGraceMs = 3 * 60 * 60 * 1000;
const minimumPriorCoverage = 0.99;

type BulkDay = {
	session: string;
	prices: [string, { close: number; volume: number; open?: number; high?: number; low?: number }][];
	splits: [string, number][];
};

/** A partial early bulk response is retried only when history gives us a baseline. */
export function isUsBulkFeedReady(input: {
	prices: Map<string, unknown>;
	roster: UsUniverseListing[];
	priorObserved: { stock: number; etf: number };
	closesAt: string | null;
	now: number;
}): boolean {
	if (!input.closesAt || !Number.isFinite(Date.parse(input.closesAt))) return true;
	if (input.now >= Date.parse(input.closesAt) + bulkDeliveryGraceMs) return true;
	const observedNow = { stock: 0, etf: 0 };
	for (const listing of input.roster) {
		const asset = listing.asset === 'etf' ? 'etf' : 'stock';
		if (input.prices.has(listing.symbol)) observedNow[asset]++;
	}
	return (['stock', 'etf'] as const).every((asset) => {
		const previous = input.priorObserved[asset];
		return previous <= 0 || observedNow[asset] >= Math.ceil(previous * minimumPriorCoverage);
	});
}

async function isCurrentBulkFeedReady(
	store: UsUniverseStore,
	env: Env,
	session: string,
	prices: Map<string, unknown>,
	now: number
): Promise<boolean> {
	const close = exchangeSessions('US', session, session, env.calendarYears)?.[0]?.closesAt ?? null;
	if (!close || now >= Date.parse(close) + bulkDeliveryGraceMs) return true;
	const previousSession = (await store.listCompleteSessions(1, session)).results[0]?.session;
	if (!previousSession) return true;
	const [roster, priorObserved] = await Promise.all([
		store.getRoster(session),
		store.priorObservedCounts(session, previousSession)
	]);
	return isUsBulkFeedReady({ prices, roster, priorObserved, closesAt: close, now });
}

async function cachedBulkDay(
	history: R2Bucket,
	key: string,
	session: string
): Promise<BulkDay | null> {
	const object = await history.get(key);
	if (!object) return null;
	try {
		const value = (await object.json()) as BulkDay;
		if (value.session !== session || !Array.isArray(value.prices) || !Array.isArray(value.splits))
			return null;
		if (
			![...value.prices, ...value.splits].every(
				(row) => Array.isArray(row) && typeof row[0] === 'string'
			)
		)
			return null;
		return value;
	} catch {
		return null;
	}
}

async function advanceBulkUsDay(input: {
	store: UsUniverseStore;
	env: Env;
	client: ReturnType<typeof createEodhdInsightsClient>;
	budget: MarketBudget;
	session: string;
	job: Awaited<ReturnType<UsUniverseStore['getJob']>>;
	now: number;
	batch: number;
	includeEtfs: boolean;
}): Promise<UsUniverseAdvanceResult> {
	const { store, env, client, budget, session, now, batch, includeEtfs } = input;
	let job = input.job;
	let listingsCall = 0;
	const etfFeedKey = `insights/us-universe-bulk/${session}-etfs.json`;
	const feedKey = includeEtfs ? etfFeedKey : `insights/us-universe-bulk/${session}.json`;
	let feed = await cachedBulkDay(env.HISTORY, etfFeedKey, session);
	if (!feed && !includeEtfs) feed = await cachedBulkDay(env.HISTORY, feedKey, session);
	let reservation: Awaited<ReturnType<MarketBudget['reserve']>> = null;
	if (!feed) {
		reservation = await budget.reserve('eodhd', 201);
		if (!reservation)
			return {
				session,
				done: false,
				shouldContinue: false,
				retryAfterSeconds: retryDelaySeconds,
				status: 'running',
				completeCount: job?.completeCount,
				expectedCount: job?.expectedCount
			};
	} else if (!job) {
		reservation = await budget.reserve('eodhd', 1);
		if (!reservation)
			return {
				session,
				done: false,
				shouldContinue: false,
				retryAfterSeconds: retryDelaySeconds,
				status: 'running'
			};
	}
	if (!job) {
		try {
			listingsCall = 1;
			const rosterRaw = await client.listings();
			const roster = await Promise.all(
				rosterRaw.map(async (item) => ({
					symbol: item.symbol,
					name: item.name,
					identity: item.identity,
					venue: item.venue === 'Nasdaq' ? ('Nasdaq' as const) : ('NYSE' as const),
					...(item.asset === 'etf' ? { asset: 'etf' as const, etfVenue: item.venue } : {}),
					securityId: await stableSecurityId(item.identity)
				}))
			);
			await store.ensureJob(session, roster, new Date(now).toISOString(), now);
			job = await store.getJob(session);
		} catch (error) {
			if (reservation) await budget.settle(reservation, listingsCall);
			throw error;
		}
	}
	if (!job) return { session, done: true, shouldContinue: false, status: 'failed' };
	let attempted = listingsCall;
	if (!feed) {
		try {
			if (!listingsCall) {
				attempted++;
				await client.listings();
			}
			attempted += 200;
			const [prices, splits] = await Promise.all([client.prices(session), client.splits(session)]);
			if (prices.size === 0) throw new Error('US bulk daily prices are not ready');
			if (!(await isCurrentBulkFeedReady(store, env, session, prices, now)))
				throw new Error('US bulk daily prices are still being delivered');
			feed = { session, prices: [...prices], splits: [...splits] };
			await env.HISTORY.put(feedKey, JSON.stringify(feed), {
				httpMetadata: { contentType: 'application/json' }
			});
		} catch {
			if (reservation) await budget.settle(reservation, attempted);
			return {
				session,
				done: false,
				shouldContinue: false,
				retryAfterSeconds: retryDelaySeconds,
				status: 'running',
				completeCount: job.completeCount,
				expectedCount: job.expectedCount
			};
		}
	}
	const prices = new Map(feed.prices),
		splits = new Map(feed.splits);
	const previousSession = (await store.listCompleteSessions(1, session)).results[0]?.session;
	const captures: Parameters<UsUniverseStore['completeBatch']>[1] = [];
	let claimedCount = 0;
	const windowFrom = historyStart(session);
	const datesByStart = new Map<string, string[]>();
	const encode = new TextEncoder();
	function tradingDates(from: string) {
		const cached = datesByStart.get(from);
		if (cached) return cached;
		const dates = exchangeSessions('US', from, session, env.calendarYears)?.map(({ date }) => date);
		if (!dates?.length) throw new Error('US universe capture needs a trading calendar');
		datesByStart.set(from, dates);
		return dates;
	}
	try {
		for (let index = 0; index < batch; index++) {
			const token = crypto.randomUUID();
			const listing = await store.claimNext(session, token, now, 600_000);
			if (!listing) break;
			claimedCount++;
			try {
				let previous = previousSession
					? await store.readRawCapture(previousSession, listing.symbol, listing.securityId)
					: null;
				if (listing.asset === 'etf' && (!previous || previous.from > windowFrom)) {
					const seed = await store.readEtfSeed(listing.securityId, session, true);
					if (seed && (!previous || seed.from < previous.from)) {
						const bars = new Map(seed.bars.map((row) => [row.session, row]));
						for (const row of previous?.bars ?? []) bars.set(row.session, row);
						const splits = new Map(seed.splits.map((row) => [row.session, row]));
						for (const row of previous?.splits ?? []) splits.set(row.session, row);
						previous = {
							...seed,
							bars: [...bars.values()].sort((a, b) => a.session.localeCompare(b.session)),
							splits: [...splits.values()].sort((a, b) => a.session.localeCompare(b.session))
						};
					}
				}
				if (!previous && listing.asset !== 'etf') {
					const fallbackReservation = await budget.reserve('eodhd', 2);
					if (!fallbackReservation) throw new Error('budget_exhausted');
					let fallbackCalls = 0;
					try {
						const from = windowFrom;
						const schedule = tradingDates(from);
						const capture = await captureUsUniverseSymbol({
							from,
							session,
							tradingDates: new Set(schedule),
							previous: null,
							loadPrices: (start, end) => {
								fallbackCalls++;
								return client.history(listing.symbol, start, end);
							},
							loadSplits: (start, end) => {
								fallbackCalls++;
								return client.splitHistory(listing.symbol, start, end);
							}
						});
						const yearData = deriveUs52WeekData({
							session,
							capture: { from, splitsFrom: from, bars: capture.bars, splits: capture.splits },
							tradingSessions: schedule
						});
						const recentFrom = schedule[Math.max(0, schedule.length - 65)]!;
						captures.push({
							listing,
							token,
							recentRows: {
								high52Week: yearData.high52Week,
								bars: capture.bars
									.filter((bar) => bar.session >= recentFrom)
									.map((bar) => ({
										date: bar.session,
										close: bar.close,
										volume: bar.volume,
										...(bar.open !== undefined && bar.high !== undefined && bar.low !== undefined
											? { open: bar.open, high: bar.high, low: bar.low }
											: {})
									})),
								splits: capture.splits.filter((split) => split.session >= recentFrom)
							},
							rawBytes: encode.encode(
								JSON.stringify({
									symbol: listing.symbol,
									from,
									to: session,
									bars: capture.bars,
									splits: capture.splits
								})
							),
							hasData: capture.bars.some((bar) => bar.session === session)
						});
					} finally {
						await budget.settle(fallbackReservation, fallbackCalls);
					}
					continue;
				}
				// ETFs begin with the first captured bulk day. Keep their true coverage
				// until the rolling window has a full year of saved daily prices.
				const etfFrom = previous?.from ?? session;
				const from = listing.asset === 'etf' && etfFrom > windowFrom ? etfFrom : windowFrom;
				const schedule = tradingDates(from);
				const bars = (previous?.bars ?? []).filter(
					(bar) => bar.session >= from && bar.session < session
				);
				const quote = prices.get(listing.symbol);
				if (quote) bars.push({ session, ...quote, adjustedClose: null });
				const factor = splits.get(listing.symbol);
				const allSplits = (previous?.splits ?? []).filter(
					(split) => split.session >= from && split.session < session
				);
				if (factor) allSplits.push({ session, priceFactor: factor });
				const yearData = deriveUs52WeekData({
					session,
					capture: { from, splitsFrom: from, bars, splits: allSplits },
					tradingSessions: schedule
				});
				const recentFrom = schedule[Math.max(0, schedule.length - 65)]!;
				captures.push({
					listing,
					token,
					recentRows: {
						high52Week: yearData.high52Week,
						bars: bars
							.filter((bar) => bar.session >= recentFrom)
							.map((bar) => ({
								date: bar.session,
								close: bar.close,
								volume: bar.volume,
								...(bar.open !== undefined && bar.high !== undefined && bar.low !== undefined
									? { open: bar.open, high: bar.high, low: bar.low }
									: {})
							})),
						splits: allSplits.filter((split) => split.session >= recentFrom)
					},
					rawBytes: encode.encode(
						JSON.stringify({ symbol: listing.symbol, from, to: session, bars, splits: allSplits })
					),
					hasData: bars.some((bar) => bar.session === session)
				});
			} catch (error) {
				await store.failSymbol(session, token, listing.symbol, providerErrorCode(error), true, now);
			}
		}
		if (captures.length) {
			try {
				await store.completeBatch(session, captures, now);
			} catch (error) {
				for (const { listing, token } of captures)
					await store.failSymbol(
						session,
						token,
						listing.symbol,
						providerErrorCode(error),
						true,
						now
					);
			}
		}
	} finally {
		if (reservation) await budget.settle(reservation, attempted);
	}
	const progress = await store.getProgress(session),
		done = progress?.status === 'complete';
	if (done && !(await store.getFx(session))) {
		const fxReservation = await budget.reserve('eodhd', 1);
		if (fxReservation) {
			let fxCalls = 0;
			try {
				fxCalls++;
				const rate = await client.usdJpy(session);
				if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
					const revision = await crypto.subtle.digest(
						'SHA-256',
						new TextEncoder().encode(String(rate))
					);
					const revisionId = `eodhd-usdjpy-${session}-${Array.from(
						new Uint8Array(revision),
						(part) => part.toString(16).padStart(2, '0')
					)
						.join('')
						.slice(0, 16)}`;
					await store.setFx(
						session,
						{ date: session, rate, observedAt: new Date(now).toISOString(), revisionId },
						now
					);
				}
			} catch {
				/* FX is optional and retried on a later tick. */
			}
			await budget.settle(fxReservation, fxCalls);
		}
	}
	return {
		session,
		done,
		shouldContinue: !done && claimedCount > 0,
		status: progress?.status ?? 'failed',
		completeCount: progress?.completeCount,
		expectedCount: progress?.expectedCount
	};
}

function batchSize(value: Env['INSIGHTS_US_BATCH_SIZE']): number {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^\d+$/.test(value)
				? Number(value)
				: defaultBatchSize;
	return Number.isSafeInteger(parsed)
		? Math.max(1, Math.min(maximumBatchSize, parsed))
		: defaultBatchSize;
}

export function stableSecurityId(identity: string): Promise<string> {
	if (/^[A-Za-z0-9._-]{1,64}$/.test(identity)) return Promise.resolve(identity);
	return crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)).then(
		(digest) =>
			`eodhd-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
				.join('')
				.slice(0, 48)}`
	);
}

function providerErrorCode(error: unknown): string {
	if (error instanceof ProviderError) return error.code;
	return 'capture_error';
}

function providerHeadroom(
	usage: Awaited<ReturnType<ReturnType<typeof createEodhdInsightsClient>['usage']>>,
	now: number,
	fallback: number
) {
	if (
		!usage ||
		!isProviderSession(usage.date) ||
		!Number.isSafeInteger(usage.dailyLimit) ||
		!Number.isSafeInteger(usage.calls) ||
		!Number.isSafeInteger(usage.extraLimit)
	)
		return fallback;
	const today = new Date(now).toISOString().slice(0, 10);
	if (usage.date > today) return 0;
	const base = usage.date < today ? usage.dailyLimit : Math.max(0, usage.dailyLimit - usage.calls);
	return base + usage.extraLimit;
}

function historyStart(session: string): string {
	const date = new Date(`${session}T00:00:00Z`);
	date.setUTCFullYear(date.getUTCFullYear() - 1);
	return date.toISOString().slice(0, 10);
}

/** Advances one bounded slice of the frozen NYSE/Nasdaq one-year capture. */
export async function advanceUsUniverse(
	targetSession: string,
	env: Env,
	requestFetch: typeof fetch = globalThis.fetch,
	now = Date.now()
): Promise<UsUniverseAdvanceResult> {
	const store = new UsUniverseStore(env.DB, env.HISTORY);
	let job = await store.getOldestActiveJob();
	const session = job?.session ?? targetSession;
	if (!isProviderSession(session))
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	if (!job) {
		job = await store.getJob(session);
		if (job?.status === 'complete')
			return {
				session,
				done: true,
				shouldContinue: false,
				status: 'complete',
				completeCount: job.completeCount,
				expectedCount: job.expectedCount
			};
	}
	const bulkHistoryEnabled =
		env.INSIGHTS_EODHD_MODE === 'bulk' && env.INSIGHTS_US_BULK_HISTORY_MODE === 'enabled';
	if (bulkHistoryEnabled) {
		if (job && (await hasUsBulkHistoryPlan(env.DB, job.session))) {
			return advanceUsBulkHistory(job.session, env, { stableSecurityId, requestFetch, now });
		}
		if (job?.status === 'running') {
			const priorSessions = await store.listCompleteSessions(1, job.session);
			if (
				priorSessions.results.length === 0 &&
				(await isPristineUsInitialJob(env.DB, job.session))
			) {
				return advanceUsBulkHistory(job.session, env, { stableSecurityId, requestFetch, now });
			}
		} else if (!job) {
			const priorSessions = await store.listCompleteSessions(1, session);
			if (priorSessions.results.length === 0) {
				return advanceUsBulkHistory(session, env, { stableSecurityId, requestFetch, now });
			}
		}
	}
	if (job?.status === 'failed')
		return {
			session,
			done: true,
			shouldContinue: false,
			status: 'failed',
			completeCount: job.completeCount,
			expectedCount: job.expectedCount
		};

	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key) return { session, done: true, shouldContinue: false, status: 'blocked' };
	const apiKey = await new MarketVault(env.DB, key).read('eodhd');
	if (!apiKey) return { session, done: true, shouldContinue: false, status: 'blocked' };
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	const policy = await budget.policy('eodhd').catch(() => null);
	if (!policy || policy.daily < 1 || !env.HISTORY)
		return { session, done: true, shouldContinue: false, status: 'blocked' };
	const status = await budget.status('eodhd').catch(() => null);
	if (!status) return { session, done: true, shouldContinue: false, status: 'blocked' };

	const maxCalls = maximumBatchSize * 2 + 2;
	if (env.INSIGHTS_EODHD_MODE === 'bulk') {
		const previous = (await store.listCompleteSessions(1, session)).results[0]?.session;
		const schedule = previous ? exchangeSessions('US', previous, session, env.calendarYears) : null;
		const isNextSession = Boolean(
			previous &&
			schedule?.length === 2 &&
			schedule[0]?.date === previous &&
			schedule[1]?.date === session
		);
		if (isNextSession) {
			try {
				const includeEtfs = !job || (await store.hasEtfs(session));
				const result = await advanceBulkUsDay({
					store,
					env,
					client: createEodhdInsightsClient(apiKey, requestFetch, maxCalls, { includeEtfs }),
					budget,
					session,
					job,
					now,
					batch: batchSize(env.INSIGHTS_US_BATCH_SIZE),
					includeEtfs
				});
				return result;
			} catch {
				return { session, done: true, shouldContinue: false, status: 'failed' };
			}
		}
	}
	const client = createEodhdInsightsClient(apiKey, requestFetch, maxCalls);
	const usage = await client.usage().catch(() => null);
	const headroom = providerHeadroom(
		usage,
		now,
		Math.max(0, conservativeProviderLimit - status.day.committed - status.day.reserved)
	);
	const available = Math.min(
		status.day.remaining,
		status.month.remaining,
		headroom,
		maximumBatchSize * 2 + 2
	);
	if (available < 2)
		return {
			session,
			done: false,
			shouldContinue: false,
			retryAfterSeconds: retryDelaySeconds,
			status: 'running',
			completeCount: job?.completeCount,
			expectedCount: job?.expectedCount
		};

	const isNewJob = !job;
	const size = Math.min(
		batchSize(env.INSIGHTS_US_BATCH_SIZE),
		Math.floor((available - (isNewJob ? 1 : 0)) / 2)
	);
	if (size < 1)
		return {
			session,
			done: false,
			shouldContinue: false,
			retryAfterSeconds: retryDelaySeconds,
			status: 'running',
			completeCount: job?.completeCount,
			expectedCount: job?.expectedCount
		};
	const reservation = await budget.reserve('eodhd', size * 2 + (isNewJob ? 1 : 0));
	if (!reservation)
		return {
			session,
			done: false,
			shouldContinue: false,
			retryAfterSeconds: retryDelaySeconds,
			status: 'running',
			completeCount: job?.completeCount,
			expectedCount: job?.expectedCount
		};
	let attempted = 0;
	let roster: UsUniverseListing[] | undefined;
	if (!job) {
		try {
			attempted++;
			const listings = await client.listings();
			roster = await Promise.all(
				listings.map(async (item) => ({
					symbol: item.symbol,
					name: item.name,
					venue: item.venue === 'Nasdaq' ? ('Nasdaq' as const) : ('NYSE' as const),
					identity: item.identity,
					securityId: await stableSecurityId(item.identity)
				}))
			);
			if (!roster.length) throw new Error('No eligible common stocks in provider roster');
			const from = historyStart(session);
			const schedule = exchangeSessions('US', from, session, env.calendarYears);
			if (!schedule?.length || schedule.at(-1)?.date !== session)
				throw new Error('Session is not a verified US market close');
			await store.ensureJob(session, roster, new Date(now).toISOString(), now);
			job = await store.getJob(session);
		} catch {
			await budget.settle(reservation, attempted);
			return { session, done: true, shouldContinue: false, status: 'failed' };
		}
	}
	if (!job) {
		await budget.settle(reservation, attempted);
		return { session, done: true, shouldContinue: false, status: 'failed' };
	}
	const from = historyStart(session);
	const schedule = exchangeSessions('US', from, session, env.calendarYears);
	if (!schedule?.length || schedule.at(-1)?.date !== session) {
		await budget.settle(reservation, 0);
		return { session, done: true, shouldContinue: false, status: 'failed' };
	}
	const scheduled = new Set(schedule.map(({ date }) => date));
	const recentFrom = schedule[Math.max(0, schedule.length - 65)]!.date;
	let interrupted = false;
	let claimedCount = 0;
	try {
		const previousSession = (await store.listCompleteSessions(1, session)).results[0]?.session;
		for (let index = 0; index < size; index++) {
			const ownerToken = crypto.randomUUID();
			const claimed = await store.claimNext(session, ownerToken, now, 600_000);
			if (!claimed) break;
			claimedCount++;
			try {
				const previous = previousSession
					? await store.readRawCapture(previousSession, claimed.symbol, claimed.securityId)
					: null;
				const { bars, splits } = await captureUsUniverseSymbol({
					from,
					session,
					tradingDates: scheduled,
					previous,
					loadPrices: (start, end) => {
						attempted++;
						return client.history(claimed.symbol, start, end);
					},
					loadSplits: (start, end) => {
						attempted++;
						return client.splitHistory(claimed.symbol, start, end);
					}
				});
				const yearData = deriveUs52WeekData({
					session,
					capture: { from, splitsFrom: from, bars, splits },
					tradingSessions: schedule.map(({ date }) => date)
				});
				const recentBars = bars
					.filter(({ session: date }) => date >= recentFrom)
					.map(({ session: date, close, volume, open, high, low }) => ({
						date,
						close,
						volume,
						...(open !== undefined && high !== undefined && low !== undefined
							? { open, high, low }
							: {})
					}));
				const recentSplits = splits.filter(({ session: date }) => date >= recentFrom);
				const rawBytes = new TextEncoder().encode(
					JSON.stringify({ symbol: claimed.symbol, from, to: session, bars, splits })
				);
				const hasData = bars.some(({ session: date }) => date === session);
				await store.completeSymbol(
					session,
					ownerToken,
					claimed.symbol,
					{
						recentRows: { bars: recentBars, splits: recentSplits, high52Week: yearData.high52Week },
						rawBytes,
						hasData
					},
					now
				);
			} catch (error) {
				const systemic =
					error instanceof ProviderError &&
					(error.status === 402 ||
						error.status === 429 ||
						error.code === 'rate_limited' ||
						error.code === 'authentication' ||
						error.code === 'transport_error' ||
						error.status === 423);
				await store.failSymbol(
					session,
					ownerToken,
					claimed.symbol,
					providerErrorCode(error),
					systemic || claimed.attempts < 4,
					now
				);
				if (systemic) {
					interrupted = true;
					break;
				}
			}
		}
	} finally {
		await budget.settle(reservation, attempted);
	}

	if (!(await store.getFx(session)) && available > attempted + 1) {
		const fxReservation = await budget.reserve('eodhd', 1);
		if (fxReservation) {
			let fxCalls = 0;
			try {
				fxCalls++;
				const rate = await client.usdJpy(session);
				if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
					const revision = await crypto.subtle.digest(
						'SHA-256',
						new TextEncoder().encode(String(rate))
					);
					const revisionId = `eodhd-usdjpy-${session}-${Array.from(
						new Uint8Array(revision),
						(part) => part.toString(16).padStart(2, '0')
					)
						.join('')
						.slice(0, 16)}`;
					await store.setFx(
						session,
						{ date: session, rate, observedAt: new Date(now).toISOString(), revisionId },
						now
					);
				}
			} catch {
				/* FX is optional; retry on a later bounded tick. */
			}
			await budget.settle(fxReservation, fxCalls);
		}
	}
	const progress = await store.getProgress(session);
	const done = progress?.status === 'complete';
	return {
		session,
		done,
		shouldContinue: !done && !interrupted && claimedCount > 0,
		...(interrupted ? { retryAfterSeconds: retryDelaySeconds } : {}),
		status: progress?.status ?? 'failed',
		completeCount: progress?.completeCount,
		expectedCount: progress?.expectedCount
	};
}
