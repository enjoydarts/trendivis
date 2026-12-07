import {
	MarketBudget,
	marketBudgetLimits,
	type MarketBudgetConfig
} from './lib/server/market-budget.ts';
import { MarketCaptureWitnesses } from './lib/server/market-capture-witnesses.ts';
import { MarketDailyScanStore } from './lib/server/market-daily-scans.ts';
import { runEodhdScanStep } from './lib/server/market-eodhd-scan.ts';
import { MarketImportStore } from './lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from './lib/server/market-jquants-page-store.ts';
import { runJQuantsScanStep } from './lib/server/market-jquants-scan.ts';
import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';
import { loadMarketVaultKey, MarketVault } from './lib/server/market-vault.ts';

interface DailyScanMessage {
	jobId: string;
}

type DailyScanEnv = Pick<Cloudflare.Env, 'DB'> &
	MarketBudgetConfig & {
		MARKET_SCAN_MODE: string;
		DAILY_SCANS: Queue<DailyScanMessage>;
		HISTORY?: R2Bucket;
		MARKET_DATA_VAULT_KEY?: string;
	};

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

function retryAt(message: Message<DailyScanMessage>, availableAt: number) {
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
		const jobs = await store.listReady({ mode, provider });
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
		if (!config) {
			batch.ackAll();
			return;
		}
		const { mode, marketList } = config;
		const store = new MarketDailyScanStore(env.DB);
		for (const message of batch.messages) {
			try {
				const jobId = message.body?.jobId;
				if (typeof jobId !== 'string' || !jobIdPattern.test(jobId)) {
					message.ack();
					continue;
				}
				const job = await store.get(jobId);
				if (job?.mode !== mode || !marketList.some(({ provider }) => provider === job.provider)) {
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
				const { leaseToken } = lease;
				const step = await store.next(jobId, leaseToken);
				if (!step) {
					message.ack();
					continue;
				}
				let progress;
				if (mode === 'fixture') {
					// Synthetic pages exercise checkpoints without fetching or publishing market data.
					const nextCursor =
						lease.job.provider === 'jquants' && !step.cursor ? 'fixture-page-2' : null;
					progress = await store.checkpoint(jobId, leaseToken, step, nextCursor);
				} else {
					const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
					const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
					if (!env.HISTORY || !key || !(await budget.policy(job.provider))) {
						progress = await store.fail(jobId, leaseToken, step, 'not_configured', {
							retryable: false
						});
					} else {
						const vault = new MarketVault(env.DB, key);
						const outcome =
							job.provider === 'jquants'
								? await runJQuantsScanStep(lease.job, step, leaseToken, {
										store: new MarketJQuantsPageStore(env.DB, env.HISTORY),
										vault,
										budget
									})
								: await runEodhdScanStep(lease.job, step, {
										store: new MarketImportStore(env.DB, env.HISTORY),
										vault,
										budget
									});
						if (outcome.status === 'success') {
							progress = await store.checkpoint(jobId, leaseToken, step, outcome.cursor);
						} else if (outcome.status === 'deferred') {
							progress = await store.waitForBudget(jobId, leaseToken, step, outcome.availableAt);
						} else {
							progress = await store.fail(jobId, leaseToken, step, outcome.errorCode, {
								retryable: outcome.retryable
							});
						}
					}
				}
				if (progress?.status === 'complete' && witnesses) await witnesses.attestScan(jobId);
				if (progress?.status === 'retry') {
					retryAt(message, progress.availableAt);
					continue;
				}
				if (progress?.status === 'active' && (await store.release(jobId, leaseToken))) {
					await env.DAILY_SCANS.send({ jobId });
				}
				message.ack();
			} catch {
				message.retry();
			}
		}
	}
} satisfies ExportedHandler<DailyScanEnv, DailyScanMessage>;

export default worker;
