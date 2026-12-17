import { advanceRenewalObservations } from './lib/server/insights/renewal-observations.ts';
import { withD1Usage } from './lib/server/d1-usage.ts';
import { checkD1Usage, type D1EmailBindings } from './lib/server/d1-email.ts';
import { advanceRenewalEditions } from './lib/server/insights/renewal-store.ts';
import { MarketCaptureWitnesses } from './lib/server/market-capture-witnesses.ts';
import { runScheduledAnalyses } from './lib/server/ai-market/scheduled.ts';
import type { KeyBindings } from './lib/server/ai-market/runs.ts';
import {
	exchangeSessions,
	isProviderSession,
	ProviderError,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import {
	readExchangeCalendarYears,
	refreshExchangeCalendars
} from './lib/server/market-calendar-years.ts';
import {
	dailyRecoveryScope,
	dailyScanConfig,
	dailyScanDeadLetterQueue,
	dailyScanQueue,
	dailyScanRecoveryCron,
	parseDailyRecoveryTarget
} from './lib/server/market-daily-dispatch.ts';
import {
	MarketDailyRecoveryStore,
	type DailyRecoveryTarget
} from './lib/server/market-daily-recovery.ts';
import { MarketDailyScanStore } from './lib/server/market-daily-scans.ts';
import { collectDailyMarketIndices } from './lib/server/market-index-collector.ts';
import { MarketIndexPreparedStore } from './lib/server/market-index-prepared.ts';
import { syncNativeSoxIndex } from './lib/server/market-index-sox.ts';
import { MarketIndexBackfillStore } from './lib/server/market-index-backfill-store.ts';
import {
	advanceMarketIndexBackfill,
	indexBackfillProvider,
	type MarketIndexBackfillMessage
} from './lib/server/market-index-backfill.ts';
import { publishLatestJpInsights } from './lib/server/insights/jp-auto-publish.ts';
import { ensureJpInsightsHistoryBootstrap } from './lib/server/insights/jp-history-bootstrap.ts';
import { UsUniverseStore } from './lib/server/insights/us-universe-store.ts';
import { advanceUsUniverse } from './lib/server/insights/us-universe-runner.ts';
import { advanceUsEtfBackfill } from './lib/server/insights/us-etf-backfill-runner.ts';
import { publishCompletedUsUniverse } from './lib/server/insights/us-universe-publish.ts';
import { collectUsLive } from './lib/server/insights/us-live.ts';
import { usLiveCron, usLiveSlot } from './lib/server/insights/us-live-schedule.ts';
import { collectUsdJpy, usdJpyCron } from './lib/server/insights/usd-jpy.ts';
import {
	advanceJQuantsBackfill,
	jquantsBackfillCron,
	marketBackfillMode,
	scheduleJQuantsBackfill,
	type JQuantsBackfillMessage
} from './lib/server/market-jquants-backfill-runner.ts';
import { scheduledScanDate, scheduledUsEquitiesDate } from './lib/server/market-scan-schedule.ts';
import { advanceMarketScanStep, type MarketScanStepEnv } from './lib/server/market-scan-step.ts';
import {
	advanceTopixBackfill,
	marketTopixMode,
	scheduleTopixBackfill,
	topixBackfillCron,
	type TopixBackfillMessage
} from './lib/server/market-topix-backfill-runner.ts';

type ScanMessage =
	| { jobId: string; generation?: number }
	| MarketIndexBackfillMessage
	| JQuantsBackfillMessage
	| TopixBackfillMessage
	| MarketIndexSeriesMessage
	| { soxNativeHistoryThrough: string }
	| { session: string };

type MarketIndexSeriesMessage = {
	indexSeriesProvider: 'eodhd' | 'jquants';
	indexSeriesMonth: string;
};

interface DailyScanEnv extends MarketScanStepEnv, KeyBindings, D1EmailBindings {
	D1_USAGE?: AnalyticsEngineDataset;
	AI_MARKET_AUTOMATION?: string;
	calendarYears?: ExchangeCalendarYears;
	MARKET_SCAN_MODE: string;
	MARKET_INDEX_MODE?: string;
	MARKET_JQUANTS_INDEX_ENABLED?: string;
	INSIGHTS_MODE?: string;
	RENEWAL_HOME?: string;
	RENEWAL_JOBS?: string;
	INSIGHTS_EODHD_MODE?: string;
	INSIGHTS_US_LIVE_MODE?: string;
	INSIGHTS_JP_HISTORY_BOOTSTRAP?: string;
	INSIGHTS_US_BATCH_SIZE?: string;
	INSIGHTS_US_BULK_HISTORY_MODE?: string;
	US_INSIGHTS?: Queue<{ session: string }>;
	US_INSIGHTS_QUEUE_NAME?: string;
	DAILY_SCANS: Queue<DailyRecoveryTarget>;
	INDEX_BACKFILL?: Queue<MarketIndexBackfillMessage | MarketIndexSeriesMessage>;
	MARKET_SCAN_QUEUE_NAME?: string;
	MARKET_SCAN_DLQ_NAME?: string;
	JQUANTS_BACKFILL?: Queue<JQuantsBackfillMessage>;
	MARKET_BACKFILL_QUEUE_NAME?: string;
	TOPIX_BACKFILL?: Queue<TopixBackfillMessage>;
	MARKET_TOPIX_QUEUE_NAME?: string;
}

const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function soxNativeHistoryThrough(value: unknown): string | null {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		!('soxNativeHistoryThrough' in value) ||
		typeof value.soxNativeHistoryThrough !== 'string' ||
		!isProviderSession(value.soxNativeHistoryThrough)
	)
		return null;
	return value.soxNativeHistoryThrough;
}

function indexSeriesMarker(
	value: unknown
): { provider: 'eodhd' | 'jquants'; month: string } | null {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		!('indexSeriesProvider' in value) ||
		(value.indexSeriesProvider !== 'eodhd' && value.indexSeriesProvider !== 'jquants') ||
		!('indexSeriesMonth' in value) ||
		typeof value.indexSeriesMonth !== 'string' ||
		!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value.indexSeriesMonth)
	)
		return null;
	return { provider: value.indexSeriesProvider, month: value.indexSeriesMonth };
}

type DailyConfig = NonNullable<ReturnType<typeof dailyScanConfig>>;

async function publishJpInsights(env: DailyScanEnv) {
	if (env.INSIGHTS_MODE !== 'private' || !env.HISTORY) return;
	try {
		await publishLatestJpInsights(env.DB, env.HISTORY, env.calendarYears);
	} catch {
		// Publication can be retried by the recovery cron and must not fail market collection.
		console.warn('Automatic JP Insights publication failed');
	}
}

async function publishUsInsights(
	env: DailyScanEnv,
	config: DailyConfig | null,
	scheduledTime: number
) {
	if (
		env.INSIGHTS_MODE !== 'private' ||
		!env.HISTORY ||
		config?.mode !== 'live' ||
		!config.marketList.some(({ provider }) => provider === 'eodhd')
	) {
		return;
	}
	const session = scheduledUsEquitiesDate(scheduledTime, env.calendarYears);
	if (!session) return;
	try {
		if (env.US_INSIGHTS) {
			const archive = new UsUniverseStore(env.DB, env.HISTORY);
			const pending = await archive.getOldestActiveSession();
			await env.US_INSIGHTS.send({ session: pending ?? session });
		}
	} catch (cause) {
		console.warn('Automatic US Insights publication failed', {
			code: cause instanceof ProviderError ? cause.code : 'internal',
			status: cause instanceof ProviderError ? cause.status : undefined,
			message: cause instanceof ProviderError ? cause.message : undefined
		});
	}
}

async function advanceUsInsights(env: DailyScanEnv, session: string) {
	if (env.INSIGHTS_MODE !== 'private' || !env.HISTORY || !env.US_INSIGHTS) return;
	const result = await advanceUsUniverse(session, { ...env, HISTORY: env.HISTORY });
	if (result.done)
		await publishCompletedUsUniverse(env.DB, env.HISTORY, result.session, env.calendarYears);
	if (result.shouldContinue)
		await env.US_INSIGHTS.send(
			{ session: result.session },
			{ delaySeconds: result.retryAfterSeconds ?? 1 }
		);
}

async function pollUsLive(env: DailyScanEnv, at: number) {
	if (
		env.INSIGHTS_MODE !== 'private' ||
		env.INSIGHTS_EODHD_MODE !== 'bulk' ||
		env.INSIGHTS_US_LIVE_MODE !== 'enabled' ||
		!env.HISTORY
	)
		return;
	const slot = usLiveSlot(at, env.calendarYears);
	if (!slot) return;
	try {
		await collectUsLive({ ...env, HISTORY: env.HISTORY }, slot.session, slot.slot, slot.closesAt, {
			calendarYears: env.calendarYears
		});
	} catch (cause) {
		console.warn('US delayed quote collection failed', {
			code: cause instanceof ProviderError ? cause.code : 'internal',
			status: cause instanceof ProviderError ? cause.status : undefined
		});
	}
}

async function bootstrapJpHistory(env: DailyScanEnv, now: number) {
	if (
		env.INSIGHTS_MODE !== 'private' ||
		env.INSIGHTS_JP_HISTORY_BOOTSTRAP !== 'enabled' ||
		env.MARKET_BACKFILL_MODE !== 'live'
	)
		return;
	try {
		await ensureJpInsightsHistoryBootstrap(env.DB, now, env.calendarYears);
	} catch {
		console.warn('Automatic JP history bootstrap could not be started');
	}
}

async function retryJpAfterBudgetSetup(
	env: DailyScanEnv,
	config: DailyConfig | null,
	time: number
) {
	if (
		env.INSIGHTS_MODE !== 'private' ||
		config?.mode !== 'live' ||
		!config.marketList.some(({ provider }) => provider === 'jquants')
	)
		return;
	const session = scheduledScanDate('JP', time, env.calendarYears);
	if (!session) return;
	const job = await env.DB.prepare(
		`SELECT scan.id AS jobId FROM market_daily_scans AS scan
		 JOIN market_budget_policies AS budget ON budget.provider = scan.provider
		 WHERE scan.mode = 'live' AND scan.provider = 'jquants' AND scan.session_date = ?
		   AND scan.status = 'failed' AND budget.daily_limit > 0 AND budget.monthly_limit > 0
		   AND EXISTS (SELECT 1 FROM market_daily_scan_symbols WHERE job_id = scan.id
		               AND status = 'failed' AND error_code = 'not_configured')
		   AND NOT EXISTS (SELECT 1 FROM market_daily_scan_failures WHERE job_id = scan.id
		                   AND replay_token IS NOT NULL)`
	)
		.bind(session)
		.first<{ jobId: string }>();
	if (job)
		await new MarketDailyRecoveryStore(env.DB).replay(
			{ jobId: job.jobId, generation: 0 },
			{ mode: 'live', provider: 'jquants' }
		);
}

async function ensureJpComparisonDay(env: DailyScanEnv, config: DailyConfig | null, time: number) {
	if (env.INSIGHTS_MODE !== 'private' || config?.mode !== 'live') return;
	const jp = config.marketList.find(({ provider }) => provider === 'jquants');
	if (!jp) return;
	const session = scheduledScanDate('JP', time, env.calendarYears);
	if (!session) return;
	const store = new MarketDailyScanStore(env.DB);
	const latest = await store.findSession({ ...jp, sessionDate: session }, 'live');
	if (latest?.status !== 'complete') return;
	const from = new Date(Date.parse(session) - 14 * 86_400_000).toISOString().slice(0, 10);
	const prior = exchangeSessions('JP', from, session, env.calendarYears)?.at(-2)?.date;
	if (prior) await store.ensure({ ...jp, sessionDate: prior, mode: 'live' });
}

async function ensureJpDailyScan(env: DailyScanEnv, config: DailyConfig | null, time: number) {
	if (!config) return;
	const jp = config.marketList.find(({ provider }) => provider === 'jquants');
	if (!jp) return;
	const sessionDate = scheduledScanDate('JP', time, env.calendarYears);
	if (!sessionDate) return;
	await new MarketDailyScanStore(env.DB).ensure({
		...jp,
		sessionDate,
		mode: config.mode
	});
}

async function dispatchJpDailyScans(env: DailyScanEnv, config: DailyConfig | null) {
	if (!config?.marketList.some(({ provider }) => provider === 'jquants')) return;
	const ready = await new MarketDailyRecoveryStore(env.DB).listReady({
		mode: config.mode,
		provider: 'jquants'
	});
	if (ready.length) await env.DAILY_SCANS.sendBatch(ready.map((body) => ({ body })));
}

async function dispatchDailyScans(env: DailyScanEnv, config: DailyConfig) {
	const ready = await new MarketDailyRecoveryStore(env.DB).listReady(dailyRecoveryScope(config));
	if (ready.length) await env.DAILY_SCANS.sendBatch(ready.map((body) => ({ body })));
}

async function ensureUsBenchmarkScan(env: DailyScanEnv, config: DailyConfig | null, time: number) {
	if (
		!config ||
		config.mode !== 'live' ||
		env.INSIGHTS_MODE !== 'private' ||
		env.INSIGHTS_EODHD_MODE !== 'bulk' ||
		!config.marketList.some(({ provider }) => provider === 'eodhd')
	)
		return;
	const sessionDate = scheduledUsEquitiesDate(time, env.calendarYears);
	if (!sessionDate) return;
	const market = config.marketList.find(({ provider }) => provider === 'eodhd');
	if (!market) return;
	await new MarketDailyScanStore(env.DB).ensure({
		...market,
		sessionDate,
		mode: config.mode,
		includeUsBenchmark: true
	});
	const ready = await new MarketDailyRecoveryStore(env.DB).listReady({
		mode: config.mode,
		provider: 'eodhd'
	});
	if (ready.length) await env.DAILY_SCANS.sendBatch(ready.map((body) => ({ body })));
}

function delayUntil(availableAt: number) {
	return Math.max(1, Math.ceil((availableAt - Date.now()) / 1000));
}

async function advanceDailyScan(
	target: DailyRecoveryTarget,
	config: DailyConfig,
	env: DailyScanEnv,
	brokerRedelivery: boolean
) {
	const store = new MarketDailyScanStore(env.DB);
	const recovery = new MarketDailyRecoveryStore(env.DB);
	const { mode, marketList } = config;
	const job = await store.get(target.jobId);
	if (job?.mode !== mode || !marketList.some(({ provider }) => provider === job.provider)) return;

	const witnesses =
		mode === 'live' && job.provider === 'jquants' ? new MarketCaptureWitnesses(env.DB) : null;
	if (job.status === 'complete') {
		if (witnesses && !(await store.backfillOwns(job.id))) await witnesses.attestScan(job.id);
		if (witnesses) await publishJpInsights(env);
		return;
	}
	if (job.status === 'partial' || job.status === 'failed') {
		await recovery.record(target, 'processing');
		return;
	}
	const lease = await recovery.claim(target, mode);
	if (!lease) {
		// A killed Worker cannot release its lease. Keep genuine broker retries alive until it expires.
		const activeUntil = brokerRedelivery ? await recovery.activeUntil(target) : null;
		return activeUntil === null ? undefined : delayUntil(activeUntil);
	}

	try {
		const { job: progress } = await advanceMarketScanStep(
			store,
			lease,
			env,
			undefined,
			target.generation
		);
		switch (progress?.status) {
			case 'complete':
				if (witnesses) {
					await witnesses.attestScan(job.id);
					await publishJpInsights(env);
				}
				break;
			case 'partial':
			case 'failed':
				await recovery.record(target, 'processing');
				break;
			case 'retry': {
				const seconds = delayUntil(progress.availableAt);
				// Cron dispatches persisted work after longer waits supported by D1.
				if (seconds <= 43_200) await env.DAILY_SCANS.send(target, { delaySeconds: seconds });
				break;
			}
			case 'active':
				if (await store.release(job.id, lease.leaseToken)) await env.DAILY_SCANS.send(target);
				break;
		}
	} catch (error) {
		// Keep the original Queue delivery retryable after a processing failure.
		const releaseChecked = await store.release(job.id, lease.leaseToken).then(
			() => true,
			() => false
		);
		if (releaseChecked) throw error;
		return delayUntil(lease.leaseExpiresAt);
	}
	return undefined;
}

const worker = {
	async scheduled(controller, bindings, execution?: ExecutionContext) {
		const config = dailyScanConfig(bindings.MARKET_SCAN_MODE);
		const live = config?.mode === 'live';
		if (live && bindings.INSIGHTS_MODE === 'private' && controller.cron === usdJpyCron) {
			const fx = collectUsdJpy(bindings, controller.scheduledTime).catch((cause: unknown) => {
				console.warn('USD/JPY quote collection failed', {
					code: cause instanceof ProviderError ? cause.code : 'internal',
					status: cause instanceof ProviderError ? cause.status : undefined
				});
			});
			if (execution) execution.waitUntil(fx);
			else await fx;
		}
		if (live && controller.cron === '0 16 * * *') {
			const markets = [...new Set(config.marketList.map(({ exchange }) => exchange))];
			await refreshExchangeCalendars(bindings, markets, controller.scheduledTime);
		}
		const env = live
			? { ...bindings, calendarYears: await readExchangeCalendarYears(bindings.DB) }
			: bindings;
		if (controller.cron === usLiveCron) {
			await pollUsLive(env, controller.scheduledTime);
			return;
		}
		if (controller.cron === topixBackfillCron) {
			await scheduleTopixBackfill(env, controller.scheduledTime);
			return;
		}
		if (controller.cron === jquantsBackfillCron) {
			if (env.INSIGHTS_MODE === 'private' && env.RENEWAL_JOBS === 'enabled' && env.HISTORY) {
				const renewal = Promise.allSettled([
					advanceRenewalEditions(env.DB, env.HISTORY, env.calendarYears),
					advanceRenewalObservations(env.DB, env.HISTORY, env.calendarYears)
				]).then((results) => {
					if (results.some((result) => result.status === 'rejected')) {
						console.warn('Renewal recovery failed');
					}
				});
				if (execution) execution.waitUntil(renewal);
				else await renewal;
			}
			await bootstrapJpHistory(env, controller.scheduledTime);
			await scheduleJQuantsBackfill(env, controller.scheduledTime);
			return;
		}
		if (controller.cron === '0 8 * * *') {
			await ensureJpDailyScan(env, config, controller.scheduledTime);
			await ensureJpComparisonDay(env, config, controller.scheduledTime);
			await dispatchJpDailyScans(env, config);
			await publishJpInsights(env);
			return;
		}
		if (controller.cron === '5 16 * * *') {
			await ensureUsBenchmarkScan(env, config, controller.scheduledTime);
			await publishUsInsights(env, config, controller.scheduledTime);
			return;
		}
		// Explicit operator trigger. It is not part of the daily Cron configuration.
		if (controller.cron === '7 16 * * *') {
			if (env.INSIGHTS_MODE !== 'private' || env.INSIGHTS_EODHD_MODE !== 'bulk' || !env.HISTORY)
				throw new Error('US ETF backfill requires the private EODHD bulk Worker');
			const session = scheduledScanDate('US', controller.scheduledTime, env.calendarYears);
			if (!session) throw new Error('No eligible US session for ETF backfill');
			const result = await advanceUsEtfBackfill(session, { ...env, HISTORY: env.HISTORY });
			if (result.status === 'blocked' || result.status === 'failed')
				console.warn('US ETF backfill paused', {
					session: result.session,
					status: result.status,
					saved: result.completeCount,
					failed: result.failedCount
				});
			return;
		}
		await retryJpAfterBudgetSetup(env, config, controller.scheduledTime);
		if (controller.cron === dailyScanRecoveryCron) {
			if (live && env.INSIGHTS_MODE === 'private' && env.MARKET_INDEX_MODE === 'live') {
				const indices = Promise.all([
					collectDailyMarketIndices(env, controller.scheduledTime),
					(async () => {
						const ready = (await new MarketIndexBackfillStore(env.DB).ready(Date.now())).filter(
							(provider) =>
								provider !== 'jquants' || env.MARKET_JQUANTS_INDEX_ENABLED !== 'disabled'
						);
						if (ready.length)
							await env.INDEX_BACKFILL?.sendBatch(
								ready.map((indexBackfill) => ({ body: { indexBackfill } }))
							);
					})()
				]);
				if (execution) execution.waitUntil(indices);
				else await indices;
			}
			await ensureJpDailyScan(env, config, controller.scheduledTime);
			await ensureJpComparisonDay(env, config, controller.scheduledTime);
			await ensureUsBenchmarkScan(env, config, controller.scheduledTime);
			if (config) await dispatchDailyScans(env, config);
			await Promise.all([
				publishJpInsights(env),
				publishUsInsights(env, config, controller.scheduledTime)
			]);
			if (
				env.AI_MARKET_AUTOMATION === 'enabled' &&
				env.INSIGHTS_MODE === 'private' &&
				env.HISTORY
			) {
				await runScheduledAnalyses(
					{ ...env, HISTORY: env.HISTORY },
					controller.scheduledTime,
					env.calendarYears
				);
			}
			return;
		}
		if (!config) return;

		const { mode, marketList } = config;
		const store = new MarketDailyScanStore(env.DB);
		await Promise.all(
			marketList.map((market) => {
				const sessionDate = scheduledScanDate(
					market.exchange,
					controller.scheduledTime,
					env.calendarYears
				);
				return sessionDate
					? store.ensure({
							...market,
							sessionDate,
							mode,
							includeUsBenchmark:
								mode === 'live' &&
								env.INSIGHTS_MODE === 'private' &&
								env.INSIGHTS_EODHD_MODE === 'bulk' &&
								market.provider === 'eodhd'
						})
					: undefined;
			})
		);
		await ensureJpComparisonDay(env, config, controller.scheduledTime);
		await dispatchDailyScans(env, config);
		await publishUsInsights(env, config, controller.scheduledTime);
		if (mode === 'live' && marketList.some(({ provider }) => provider === 'jquants')) {
			const witnesses = new MarketCaptureWitnesses(env.DB);
			const progress = await Promise.allSettled([
				witnesses.reconcileScans(),
				witnesses.reconcileImports()
			]);
			if (progress.some(({ status }) => status === 'rejected')) {
				console.warn('Market capture witness reconciliation failed');
			}
		}
	},
	async queue(batch, bindings) {
		const config = dailyScanConfig(bindings.MARKET_SCAN_MODE);
		const env =
			config?.mode === 'live'
				? { ...bindings, calendarYears: await readExchangeCalendarYears(bindings.DB) }
				: bindings;
		const isDailyQueue = batch.queue === (env.MARKET_SCAN_QUEUE_NAME ?? dailyScanQueue);
		const isDeadLetterQueue =
			batch.queue === (env.MARKET_SCAN_DLQ_NAME ?? dailyScanDeadLetterQueue);
		const isBackfillQueue =
			batch.queue === (env.MARKET_BACKFILL_QUEUE_NAME ?? 'trendivis-jquants-backfill-local');
		const isTopixQueue =
			batch.queue === (env.MARKET_TOPIX_QUEUE_NAME ?? 'trendivis-topix-backfill-local');
		const isUsInsightsQueue =
			batch.queue === (env.US_INSIGHTS_QUEUE_NAME ?? 'trendivis-us-insights-local');

		for (const message of batch.messages) {
			try {
				const body = message.body;
				if (isDeadLetterQueue) {
					const target = parseDailyRecoveryTarget(body);
					if (target) await new MarketDailyRecoveryStore(env.DB).record(target, 'delivery');
				} else if (isDailyQueue && config) {
					const soxHistoryDate = soxNativeHistoryThrough(body);
					if (
						soxHistoryDate &&
						config.mode === 'live' &&
						env.INSIGHTS_MODE === 'private' &&
						env.MARKET_INDEX_MODE === 'live'
					) {
						if (!env.HISTORY) throw new Error('SOX history projection requires HISTORY');
						const summary = await syncNativeSoxIndex(
							{ DB: env.DB, HISTORY: env.HISTORY },
							soxHistoryDate,
							'history'
						);
						console.info({
							event: 'market_index_sox_history_projection_complete',
							through: soxHistoryDate,
							stored: summary?.stored ?? 0,
							empty: summary === null
						});
						message.ack();
						continue;
					}
					const indexSeries = indexSeriesMarker(body);
					if (
						indexSeries &&
						config.mode === 'live' &&
						env.INSIGHTS_MODE === 'private' &&
						env.MARKET_INDEX_MODE === 'live'
					) {
						if (!env.HISTORY) throw new Error('Index series preparation requires HISTORY');
						const result = await new MarketIndexPreparedStore(env.DB, env.HISTORY).prepareMonth(
							indexSeries.provider,
							indexSeries.month
						);
						console.info({
							event: 'market_index_month_prepared',
							...indexSeries,
							...result
						});
						message.ack();
						continue;
					}
					const indexBackfill = indexBackfillProvider(body);
					if (
						indexBackfill &&
						config.mode === 'live' &&
						env.INSIGHTS_MODE === 'private' &&
						env.MARKET_INDEX_MODE === 'live' &&
						(indexBackfill !== 'jquants' || env.MARKET_JQUANTS_INDEX_ENABLED !== 'disabled') &&
						config.marketList.some((market) => market.provider === indexBackfill)
					) {
						const delaySeconds = await advanceMarketIndexBackfill(
							env,
							indexBackfill,
							undefined,
							undefined,
							async (provider, month) => {
								if (!env.INDEX_BACKFILL)
									throw new Error('Index month preparation queue is unavailable');
								await env.INDEX_BACKFILL.send({
									indexSeriesProvider: provider,
									indexSeriesMonth: month
								});
							}
						);
						if (delaySeconds !== null)
							await env.INDEX_BACKFILL?.send({ indexBackfill }, { delaySeconds });
						message.ack();
						continue;
					}
					const target = parseDailyRecoveryTarget(body);
					const retryAfter =
						target && (await advanceDailyScan(target, config, env, message.attempts > 1));
					if (retryAfter) {
						message.retry({ delaySeconds: retryAfter });
						continue;
					}
				} else if (
					isUsInsightsQueue &&
					body &&
					typeof body === 'object' &&
					'session' in body &&
					typeof body.session === 'string' &&
					/^\d{4}-\d{2}-\d{2}$/.test(body.session)
				) {
					await advanceUsInsights(env, body.session);
				} else if (
					body &&
					typeof body === 'object' &&
					!Array.isArray(body) &&
					'runId' in body &&
					!('jobId' in body) &&
					typeof body.runId === 'string' &&
					runIdPattern.test(body.runId)
				) {
					if (isTopixQueue && marketTopixMode(env.MARKET_TOPIX_MODE)) {
						await advanceTopixBackfill(body.runId, env);
					} else if (isBackfillQueue) {
						const mode = marketBackfillMode(env.MARKET_BACKFILL_MODE);
						if (mode) {
							const prioritizeDaily =
								config?.mode === mode &&
								config.marketList.some(({ provider }) => provider === 'jquants');
							await advanceJQuantsBackfill(body.runId, env, prioritizeDaily);
						}
					}
				}
				message.ack();
			} catch {
				// An acknowledgement follows the D1 receipt even if the market provider is disabled.
				if (isDeadLetterQueue) message.retry({ delaySeconds: 60 });
				else message.retry();
			}
		}
	}
} satisfies ExportedHandler<DailyScanEnv, ScanMessage>;

export default {
	async scheduled(
		controller: ScheduledController,
		env: DailyScanEnv,
		execution?: ExecutionContext
	) {
		if (controller.cron === usLiveCron && env.D1_USAGE) {
			const check = checkD1Usage(env, controller.scheduledTime).catch(() =>
				console.warn({ event: 'd1_email_check_failed' })
			);
			if (execution) execution.waitUntil(check);
			else await check;
		}
		const workload =
			controller.cron === '7 16 * * *'
				? 'backfill.us.etf'
				: controller.cron === topixBackfillCron || controller.cron === jquantsBackfillCron
					? 'cron.jp.backfill'
					: 'cron';
		return withD1Usage(
			env,
			workload,
			(bindings) => worker.scheduled(controller, bindings, execution),
			execution
		);
	},
	queue(batch: MessageBatch<ScanMessage>, env: DailyScanEnv, execution?: ExecutionContext) {
		const workload = batch.messages.some(({ body }) =>
			Boolean(
				indexBackfillProvider(body) || soxNativeHistoryThrough(body) || indexSeriesMarker(body)
			)
		)
			? 'backfill.indices'
			: batch.queue === (env.US_INSIGHTS_QUEUE_NAME ?? 'trendivis-us-insights-local')
				? 'daily.us'
				: batch.queue.includes('backfill')
					? 'backfill.jp'
					: 'daily.scan';
		return withD1Usage(env, workload, (bindings) => worker.queue(batch, bindings), execution);
	}
} satisfies ExportedHandler<DailyScanEnv, ScanMessage>;
