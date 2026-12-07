import { MarketCaptureWitnesses } from './lib/server/market-capture-witnesses.ts';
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
import {
	advanceJQuantsBackfill,
	jquantsBackfillCron,
	marketBackfillMode,
	scheduleJQuantsBackfill,
	type JQuantsBackfillMessage
} from './lib/server/market-jquants-backfill-runner.ts';
import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';
import { advanceMarketScanStep, type MarketScanStepEnv } from './lib/server/market-scan-step.ts';
import {
	advanceTopixBackfill,
	marketTopixMode,
	scheduleTopixBackfill,
	topixBackfillCron,
	type TopixBackfillMessage
} from './lib/server/market-topix-backfill-runner.ts';

type ScanMessage =
	{ jobId: string; generation?: number } | JQuantsBackfillMessage | TopixBackfillMessage;

interface DailyScanEnv extends MarketScanStepEnv {
	MARKET_SCAN_MODE: string;
	DAILY_SCANS: Queue<DailyRecoveryTarget>;
	MARKET_SCAN_QUEUE_NAME?: string;
	MARKET_SCAN_DLQ_NAME?: string;
	JQUANTS_BACKFILL?: Queue<JQuantsBackfillMessage>;
	MARKET_BACKFILL_QUEUE_NAME?: string;
	TOPIX_BACKFILL?: Queue<TopixBackfillMessage>;
	MARKET_TOPIX_QUEUE_NAME?: string;
}

const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

type DailyConfig = NonNullable<ReturnType<typeof dailyScanConfig>>;

async function dispatchDailyScans(env: DailyScanEnv, config: DailyConfig) {
	const ready = await new MarketDailyRecoveryStore(env.DB).listReady(dailyRecoveryScope(config));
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
				if (witnesses) await witnesses.attestScan(job.id);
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
	async scheduled(controller, env) {
		if (controller.cron === topixBackfillCron) {
			await scheduleTopixBackfill(env, controller.scheduledTime);
			return;
		}
		if (controller.cron === jquantsBackfillCron) {
			await scheduleJQuantsBackfill(env, controller.scheduledTime);
			return;
		}
		const config = dailyScanConfig(env.MARKET_SCAN_MODE);
		if (!config) return;
		if (controller.cron === dailyScanRecoveryCron) {
			await dispatchDailyScans(env, config);
			return;
		}

		const { mode, marketList } = config;
		const store = new MarketDailyScanStore(env.DB);
		await Promise.all(
			marketList.map((market) => {
				const sessionDate = scheduledScanDate(market.exchange, controller.scheduledTime);
				return sessionDate ? store.ensure({ ...market, sessionDate, mode }) : undefined;
			})
		);
		await dispatchDailyScans(env, config);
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
	async queue(batch, env) {
		const config = dailyScanConfig(env.MARKET_SCAN_MODE);
		const isDailyQueue = batch.queue === (env.MARKET_SCAN_QUEUE_NAME ?? dailyScanQueue);
		const isDeadLetterQueue =
			batch.queue === (env.MARKET_SCAN_DLQ_NAME ?? dailyScanDeadLetterQueue);
		const isBackfillQueue =
			batch.queue === (env.MARKET_BACKFILL_QUEUE_NAME ?? 'trendivis-jquants-backfill-local');
		const isTopixQueue =
			batch.queue === (env.MARKET_TOPIX_QUEUE_NAME ?? 'trendivis-topix-backfill-local');

		for (const message of batch.messages) {
			try {
				const body = message.body;
				if (isDeadLetterQueue) {
					const target = parseDailyRecoveryTarget(body);
					if (target) await new MarketDailyRecoveryStore(env.DB).record(target, 'delivery');
				} else if (isDailyQueue && config) {
					const target = parseDailyRecoveryTarget(body);
					const retryAfter =
						target && (await advanceDailyScan(target, config, env, message.attempts > 1));
					if (retryAfter) {
						message.retry({ delaySeconds: retryAfter });
						continue;
					}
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

export default worker;
