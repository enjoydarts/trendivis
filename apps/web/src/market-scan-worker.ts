import { MarketCaptureWitnesses } from './lib/server/market-capture-witnesses.ts';
import { MarketDailyScanStore } from './lib/server/market-daily-scans.ts';
import {
	advanceJQuantsBackfill,
	jquantsBackfillCron,
	marketBackfillMode,
	scheduleJQuantsBackfill,
	type JQuantsBackfillMessage
} from './lib/server/market-jquants-backfill-runner.ts';
import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';
import {
	advanceTopixBackfill,
	marketTopixMode,
	scheduleTopixBackfill,
	topixBackfillCron,
	type TopixBackfillMessage
} from './lib/server/market-topix-backfill-runner.ts';
import { advanceMarketScanStep, type MarketScanStepEnv } from './lib/server/market-scan-step.ts';

interface DailyScanMessage {
	jobId: string;
}

type ScanMessage = DailyScanMessage | JQuantsBackfillMessage | TopixBackfillMessage;

interface DailyScanEnv extends MarketScanStepEnv {
	MARKET_SCAN_MODE: string;
	DAILY_SCANS: Queue<DailyScanMessage>;
	JQUANTS_BACKFILL?: Queue<JQuantsBackfillMessage>;
	MARKET_BACKFILL_QUEUE_NAME?: string;
	TOPIX_BACKFILL?: Queue<TopixBackfillMessage>;
	MARKET_TOPIX_QUEUE_NAME?: string;
}

const usMarket = { exchange: 'US', provider: 'eodhd' } as const;
const jpMarket = { exchange: 'JP', provider: 'jquants' } as const;
const markets = [jpMarket, usMarket] as const;

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function scanConfig(setting: string) {
	if (setting === 'fixture') return { mode: 'fixture', marketList: markets } as const;
	if (setting === 'live') return { mode: 'live', marketList: markets } as const;
	if (setting === 'eodhd') return { mode: 'live', marketList: [usMarket] } as const;
	if (setting === 'jquants') return { mode: 'live', marketList: [jpMarket] } as const;
	return null;
}

function retryAt(message: Message<ScanMessage>, availableAt: number) {
	const seconds = Math.ceil((availableAt - Date.now()) / 1000);
	if (seconds > 43_200) {
		// Future Cron runs requeue persisted work when a distant reset is reached.
		message.ack();
		return;
	}
	message.retry({ delaySeconds: Math.max(1, seconds) });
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
		const config = scanConfig(env.MARKET_SCAN_MODE);
		if (!config) return;
		const { mode, marketList } = config;
		const store = new MarketDailyScanStore(env.DB);
		await Promise.all(
			marketList.map((market) => {
				const sessionDate = scheduledScanDate(market.exchange, controller.scheduledTime);
				return sessionDate ? store.ensure({ ...market, sessionDate, mode }) : undefined;
			})
		);
		const provider = marketList.length === 1 ? marketList[0].provider : undefined;
		const jobs = await store.listReady({ mode, provider, excludeBackfillOwned: true });
		if (jobs.length)
			await env.DAILY_SCANS.sendBatch(jobs.map(({ id }) => ({ body: { jobId: id } })));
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
		const config = scanConfig(env.MARKET_SCAN_MODE);
		const store = new MarketDailyScanStore(env.DB);
		const isBackfillQueue =
			batch.queue === (env.MARKET_BACKFILL_QUEUE_NAME ?? 'trendivis-jquants-backfill-local');
		const isTopixQueue =
			batch.queue === (env.MARKET_TOPIX_QUEUE_NAME ?? 'trendivis-topix-backfill-local');
		for (const message of batch.messages) {
			try {
				const body = message.body;
				if (!body || typeof body !== 'object' || Array.isArray(body)) {
					message.ack();
					continue;
				}
				if ('runId' in body) {
					if (isTopixQueue) {
						if (
							typeof body.runId === 'string' &&
							jobIdPattern.test(body.runId) &&
							marketTopixMode(env.MARKET_TOPIX_MODE)
						) {
							await advanceTopixBackfill(body.runId, env);
						}
						message.ack();
						continue;
					}
					const backfillMode = marketBackfillMode(env.MARKET_BACKFILL_MODE);
					if (
						isBackfillQueue &&
						typeof body.runId === 'string' &&
						jobIdPattern.test(body.runId) &&
						backfillMode
					) {
						const prioritizeDaily =
							config?.mode === backfillMode &&
							config.marketList.some(({ provider }) => provider === 'jquants');
						await advanceJQuantsBackfill(body.runId, env, prioritizeDaily);
					}
					message.ack();
					continue;
				}
				const jobId = body.jobId;
				if (
					isBackfillQueue ||
					isTopixQueue ||
					!config ||
					typeof jobId !== 'string' ||
					!jobIdPattern.test(jobId)
				) {
					message.ack();
					continue;
				}
				const { mode, marketList } = config;
				const job = await store.get(jobId);
				if (
					job?.mode !== mode ||
					!marketList.some(({ provider }) => provider === job.provider) ||
					(await store.backfillOwns(jobId))
				) {
					message.ack();
					continue;
				}
				const witnesses =
					mode === 'live' && job.provider === 'jquants' ? new MarketCaptureWitnesses(env.DB) : null;
				if (job.status === 'complete' && witnesses) {
					await witnesses.attestScan(jobId);
					message.ack();
					continue;
				}
				const lease = await store.claim(jobId, mode);
				if (!lease) {
					if (['queued', 'active', 'retry'].includes(job.status)) {
						retryAt(message, job.availableAt);
					} else {
						message.ack();
					}
					continue;
				}
				const { job: progress } = await advanceMarketScanStep(store, lease, env);
				if (progress?.status === 'complete' && witnesses) await witnesses.attestScan(jobId);
				if (progress?.status === 'retry') {
					retryAt(message, progress.availableAt);
					continue;
				}
				if (progress?.status === 'active' && (await store.release(jobId, lease.leaseToken))) {
					await env.DAILY_SCANS.send({ jobId });
				}
				message.ack();
			} catch {
				message.retry();
			}
		}
	}
} satisfies ExportedHandler<DailyScanEnv, ScanMessage>;

export default worker;
