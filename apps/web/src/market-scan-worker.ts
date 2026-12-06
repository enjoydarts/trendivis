import { MarketDailyScanStore } from './lib/server/market-daily-scans.ts';
import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';

interface DailyScanMessage {
	jobId: string;
}

type DailyScanEnv = Pick<Cloudflare.Env, 'DB'> & {
	MARKET_SCAN_MODE: string;
	DAILY_SCANS: Queue<DailyScanMessage>;
};

const markets = [
	{ exchange: 'JP', provider: 'jquants' },
	{ exchange: 'US', provider: 'eodhd' }
] as const;

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const worker = {
	async scheduled(controller, env) {
		if (env.MARKET_SCAN_MODE !== 'fixture') return;
		const store = new MarketDailyScanStore(env.DB);
		await Promise.all(
			markets.map((market) => {
				const sessionDate = scheduledScanDate(market.exchange, controller.scheduledTime);
				return sessionDate ? store.ensure({ ...market, sessionDate, mode: 'fixture' }) : undefined;
			})
		);
		const jobs = await store.listReady({ mode: 'fixture' });
		if (jobs.length)
			await env.DAILY_SCANS.sendBatch(jobs.map(({ id }) => ({ body: { jobId: id } })));
	},
	async queue(batch, env) {
		if (env.MARKET_SCAN_MODE !== 'fixture') {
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
				const lease = await store.claim(jobId, 'fixture');
				if (!lease) {
					const job = await store.get(jobId);
					if (job?.mode === 'fixture' && ['queued', 'active', 'retry'].includes(job.status)) {
						const delaySeconds = Math.ceil((job.availableAt - Date.now()) / 1000);
						message.retry({ delaySeconds: Math.min(43_200, Math.max(1, delaySeconds)) });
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
				// Synthetic pages exercise checkpoints without fetching or publishing market data.
				const nextCursor =
					lease.job.provider === 'jquants' && !step.cursor ? 'fixture-page-2' : null;
				const progress = await store.checkpoint(jobId, leaseToken, step, nextCursor);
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
