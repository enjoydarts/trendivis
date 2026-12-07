import { createJQuantsProvider, exchangeSessions, ProviderError } from '@trendivis/providers';
import { observationOpens } from './market-analysis-input.ts';
import { jquantsPacingLimit, MarketBudget, marketBudgetLimits } from './market-budget.ts';
import { runBudgetedMarketRequest } from './market-budget-request.ts';
import { MarketCaptureWitnesses } from './market-capture-witnesses.ts';
import { MarketImportStore, MarketTopixImportLeaseError } from './market-import-store.ts';
import { protectDailyBudget } from './market-jquants-backfill-runner.ts';
import { retryDelay } from './market-jquants-scan.ts';
import type { MarketScanStepEnv } from './market-scan-step.ts';
import {
	MarketTopixBackfillStore,
	TopixBackfillError,
	type TopixBackfillReason
} from './market-topix-backfill-store.ts';
import {
	getTopixReadiness,
	isNativeTopix,
	observedTopixDates,
	topixId,
	topixSchedule,
	topixWindows
} from './market-topix-readiness.ts';
import { loadMarketVaultKey, MarketVault } from './market-vault.ts';
import { sha256 } from './v03/artifacts.ts';

type TopixMode = 'fixture' | 'live';
type TopixPlanKind = 'bootstrap' | 'roll_forward' | 'repair';
type TopixLease = NonNullable<Awaited<ReturnType<MarketTopixBackfillStore['claim']>>>;
export interface TopixBackfillMessage {
	runId: string;
}
export const topixBackfillCron = '*/6 * * * *';
const maxQueueDelay = 43_200;
const retryAfterStorage = 60_000;
const maxWindowCalls = 5;

interface TopixBackfillEnv extends MarketScanStepEnv {
	MARKET_SCAN_MODE?: string;
	TOPIX_BACKFILL?: Queue<TopixBackfillMessage>;
}

export function marketTopixMode(value: string | undefined): TopixMode | null {
	return value === 'fixture' || value === 'live' ? value : null;
}

export async function startTopixPlan(
	db: D1Database,
	bucket: R2Bucket,
	{ mode, kind, now = Date.now() }: { mode: TopixMode; kind: TopixPlanKind; now?: number }
) {
	const schedule = topixSchedule(now);
	if (!schedule) return null;
	const saved =
		mode === 'fixture'
			? new Set<string>()
			: await observedTopixDates(db, schedule, new Date(now).toISOString());
	let ready = false;
	if (saved.size === schedule.dates.length) {
		const status = await getTopixReadiness(db, bucket, now);
		if (status.state === 'storage_unavailable') return null;
		ready = status.state === 'ready';
	}
	const plans = new MarketTopixBackfillStore(db, { now: () => now });
	const calendarHash = await sha256(new TextEncoder().encode(JSON.stringify(schedule.windows)));
	const preview = await plans.preview({
		mode,
		kind,
		anchor: schedule.anchor,
		sessionDates: schedule.dates,
		calendarHash,
		windows: ready ? [] : topixWindows(schedule.dates, saved)
	});
	return plans.commit(preview.previewId, { mode, start: true });
}

async function sendNext(
	queue: Queue<TopixBackfillMessage>,
	run: Awaited<ReturnType<MarketTopixBackfillStore['get']>>,
	now: number
) {
	if (run?.status !== 'running') return;
	const delaySeconds = Math.max(0, Math.ceil((run.availableAt - now) / 1_000));
	// D1 remains authoritative across wait times longer than the queue delay.
	if (delaySeconds <= maxQueueDelay) await queue.send({ runId: run.runId }, { delaySeconds });
}

export async function scheduleTopixBackfill(env: TopixBackfillEnv, now: number) {
	const mode = marketTopixMode(env.MARKET_TOPIX_MODE);
	const queue = env.TOPIX_BACKFILL;
	if (!mode || !queue || !env.HISTORY) return;
	const plans = new MarketTopixBackfillStore(env.DB, { now: () => now });
	const prior = await plans.current(mode);
	if (prior?.status === 'paused') return;
	if (prior?.status === 'running') {
		if (prior.availableAt <= now && (prior.leaseExpiresAt ?? 0) <= now)
			await sendNext(queue, prior, now);
		return;
	}
	const schedule = topixSchedule(now);
	if (!schedule || schedule.anchor === prior?.anchor) return;
	try {
		const run = await startTopixPlan(env.DB, env.HISTORY, {
			mode,
			kind: prior ? 'roll_forward' : 'bootstrap',
			now
		});
		await sendNext(queue, run, now);
	} catch (error) {
		if (!(error instanceof TopixBackfillError) || error.code !== 'backfill_open') throw error;
		// A concurrent owner start or Cron already created the durable plan.
	}
}

async function verifyWindow(store: MarketImportStore, lease: TopixLease, now: number) {
	const sessions = exchangeSessions('JP', lease.from, lease.to);
	if (!sessions) throw new Error('Planned TOPIX calendar is unavailable');
	const dates = new Set(lease.sessionDates);
	const windows = sessions
		.filter(({ date }) => dates.has(date))
		.map((session) => ({
			session: session.date,
			notBefore: observationOpens({ market: 'JP', asset: 'index' }, session)
		}));
	if (windows.length !== dates.size)
		throw new Error('Planned TOPIX sessions no longer match the exchange calendar');
	const compaction = await store.compactMonth(topixId, lease.from.slice(0, 7));
	if (compaction.status === 'limited') return null;
	const history = await store.historyAt(topixId, windows, new Date(now).toISOString());
	if (!history) return [];
	if (history.limited || !isNativeTopix(history.instrument)) return null;
	return history.bars
		.filter((bar) => bar.basis === 'raw' && bar.volume === null && dates.has(bar.session))
		.map(({ session }) => session);
}

function budgetReset(usage: Awaited<ReturnType<MarketBudget['status']>>, now: number) {
	return Math.max(
		now + 1_000,
		usage.day.remaining === 0 ? Date.parse(usage.day.resetsAt) : 0,
		usage.month.remaining === 0 ? Date.parse(usage.month.resetsAt) : 0
	);
}

export async function advanceTopixBackfill(
	runId: string,
	env: TopixBackfillEnv,
	{
		now = Date.now,
		fetchImpl = globalThis.fetch
	}: { now?: () => number; fetchImpl?: typeof fetch } = {}
) {
	const mode = marketTopixMode(env.MARKET_TOPIX_MODE);
	const queue = env.TOPIX_BACKFILL;
	if (!mode || !queue || !env.HISTORY) return;
	const plans = new MarketTopixBackfillStore(env.DB, { now });
	if ((await plans.get(runId))?.mode !== mode) return;
	const lease = await plans.claim(runId);
	if (!lease) return;
	const next = (run: Awaited<ReturnType<MarketTopixBackfillStore['get']>>) =>
		sendNext(queue, run, now());
	const defer = async (reason: TopixBackfillReason, availableAt: number) =>
		next(await plans.defer(lease, { reason, availableAt }));
	const pause = (reason: TopixBackfillReason) =>
		plans.pause(runId, { leaseToken: lease.leaseToken, reason });
	if (mode === 'fixture') {
		if (lease.phase === 'import')
			return next(await plans.markImported(lease, { fixtureDates: lease.sessionDates }));
		return next(await plans.completeWindow(lease, { verifiedDates: lease.sessionDates }));
	}
	const store = new MarketImportStore(env.DB, env.HISTORY);
	try {
		const existing = lease.verifyOnly ? null : await store.getImport(lease.importId);
		if (lease.phase === 'verify') {
			if (
				!lease.verifyOnly &&
				(!existing ||
					!isNativeTopix(existing.instrument) ||
					existing.from !== lease.from ||
					existing.to !== lease.to)
			) {
				return next(await plans.fail(lease, { reason: 'verification_failed' }));
			}
			if (existing?.received) {
				await new MarketCaptureWitnesses(env.DB, now).attestImport(lease.importId);
				const witnessed = await env.DB.prepare(
					'SELECT 1 FROM market_import_capture_witnesses WHERE import_id=?'
				)
					.bind(lease.importId)
					.first();
				if (!witnessed) return defer('verification_pending', now() + retryAfterStorage);
			}
			const verifiedDates = await verifyWindow(store, lease, now());
			return next(
				verifiedDates === null
					? await plans.fail(lease, { reason: 'verification_failed' })
					: await plans.completeWindow(lease, { verifiedDates })
			);
		}
		if (existing) return next(await plans.markImported(lease));

		const limits = marketBudgetLimits(env);
		const policy = await new MarketBudget(env.DB, limits).policy('jquants');
		const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
		if (!policy || !key) {
			await pause('not_configured');
			return;
		}
		const apiKey = await new MarketVault(env.DB, key).read('jquants');
		if (!apiKey) {
			await pause('not_configured');
			return;
		}
		const budget = new MarketBudget(env.DB, limits, {
			requirePolicy: true,
			jquantsRequestsPerMinute: jquantsPacingLimit(env.MARKET_BACKFILL_MODE, env.MARKET_TOPIX_MODE),
			jquantsHeadroom: ['live', 'jquants'].includes(env.MARKET_SCAN_MODE ?? '')
				? protectDailyBudget(policy)
				: undefined
		});
		const usage = await budget.status('jquants', new Date(now()));
		const maxCalls = Math.min(maxWindowCalls, usage.day.remaining, usage.month.remaining);
		if (maxCalls < 1) return defer('budget', budgetReset(usage, now()));
		if (!(await plans.isLeaseActive(lease))) return;
		const result = await runBudgetedMarketRequest(
			budget,
			{ provider: 'jquants', maxCalls },
			fetchImpl,
			async (meteredFetch) => {
				let requests = 0;
				const source = createJQuantsProvider({
					apiKey,
					maxCalls,
					now: () => new Date(now()),
					fetch: (input, init) => {
						requests++;
						return meteredFetch(input, init);
					}
				});
				const instrument = await source.instrument('TOPIX', lease.to);
				if (!instrument || !isNativeTopix(instrument))
					throw new Error('Invalid TOPIX instrument identity');
				const bars = await source.bars(instrument, lease.from, lease.to);
				const expected = new Set(lease.sessionDates);
				return { instrument, bars: bars.filter(({ session }) => expected.has(session)), requests };
			},
			() => new Date(now())
		);
		if (result instanceof Response) {
			if (result.status !== 429) return defer('storage_error', now() + retryAfterStorage);
			const retryAfterMs = retryDelay(result.headers.get('retry-after'), new Date(now()));
			if (retryAfterMs !== undefined)
				return defer('rate_limited', now() + Math.max(1_000, retryAfterMs));
			return defer('budget', budgetReset(await budget.status('jquants', new Date(now())), now()));
		}
		await store.save(
			{
				...result,
				from: lease.from,
				to: lease.to,
				observedAt: new Date(now()).toISOString()
			},
			{
				id: lease.importId,
				topixLease: {
					runId,
					ordinal: lease.ordinal,
					leaseToken: lease.leaseToken
				}
			}
		);
		return next(await plans.markImported(lease));
	} catch (error) {
		if (error instanceof MarketTopixImportLeaseError) return;
		if (error instanceof ProviderError) {
			if (error.code === 'authentication') {
				await pause('provider_denied');
				return;
			}
			const delay = retryDelay(error.retryAfter, new Date(now()));
			if (error.code === 'rate_limited')
				return defer('rate_limited', now() + Math.max(retryAfterStorage, delay ?? 0));
			return next(
				await plans.fail(lease, {
					reason: error.code === 'invalid_response' ? 'invalid_response' : 'provider_error',
					retryable:
						error.code === 'transport_error' ||
						(error.status != null && error.status >= 500 && error.status < 600),
					availableAt: now() + Math.max(retryAfterStorage, delay ?? 0)
				})
			);
		}
		return next(
			await plans.fail(lease, {
				reason: 'storage_error',
				retryable: true,
				availableAt: now() + retryAfterStorage
			})
		);
	}
}
