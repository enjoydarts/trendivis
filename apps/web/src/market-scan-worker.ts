import {
	MarketBudget,
	marketBudgetLimits,
	type MarketBudgetConfig
} from './lib/server/market-budget.ts';
import { MarketDailyScanStore } from './lib/server/market-daily-scans.ts';
import { runEodhdScanStep } from './lib/server/market-eodhd-scan.ts';
import { MarketImportStore } from './lib/server/market-import-store.ts';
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
const markets = [{ exchange: 'JP', provider: 'jquants' }, usMarket] as const;

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function scanMode(setting: string) {
	if (setting === 'fixture') return 'fixture';
	if (setting === 'eodhd') return 'live';
	return null;
}

function retryAt(message: Message<DailyScanMessage>, availableAt: number) {
	const seconds = Math.ceil((availableAt - Date.now()) / 1000);
	message.retry({ delaySeconds: Math.min(43_200, Math.max(1, seconds)) });
}

const worker = {
	async scheduled(controller, env) {
		const mode = scanMode(env.MARKET_SCAN_MODE);
		if (!mode) return;
		const store = new MarketDailyScanStore(env.DB);
		const marketList = mode === 'live' ? [usMarket] : markets;
		await Promise.all(
			marketList.map((market) => {
				const sessionDate = scheduledScanDate(market.exchange, controller.scheduledTime);
				return sessionDate ? store.ensure({ ...market, sessionDate, mode }) : undefined;
			})
		);
		const jobs = (await store.listReady({ mode })).filter(
			({ provider }) => mode === 'fixture' || provider === 'eodhd'
		);
		if (jobs.length)
			await env.DAILY_SCANS.sendBatch(jobs.map(({ id }) => ({ body: { jobId: id } })));
	},
	async queue(batch, env) {
		const mode = scanMode(env.MARKET_SCAN_MODE);
		if (!mode) {
			batch.ackAll();
			return;
		}
		const store = new MarketDailyScanStore(env.DB);
		for (const message of batch.messages) {
			try {
				const jobId = message.body?.jobId;
				if (typeof jobId !== 'string' || !jobIdPattern.test(jobId)) {
					message.ack();
					continue;
				}
				const job = await store.get(jobId);
				if (job?.mode !== mode || (mode === 'live' && job.provider !== 'eodhd')) {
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
					const outcome =
						env.HISTORY && key
							? await runEodhdScanStep(lease.job, step, {
									store: new MarketImportStore(env.DB, env.HISTORY),
									vault: new MarketVault(env.DB, key),
									budget: new MarketBudget(env.DB, marketBudgetLimits(env))
								})
							: ({ status: 'failure', errorCode: 'not_configured', retryable: false } as const);
					progress =
						outcome.status === 'success'
							? await store.checkpoint(jobId, leaseToken, step, outcome.cursor)
							: await store.fail(jobId, leaseToken, step, outcome.errorCode, {
									retryable: outcome.retryable
								});
				}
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
