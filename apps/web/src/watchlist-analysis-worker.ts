import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';
import { PrivateWatchlistAlerts } from './lib/server/v03/private-watchlist-alerts.ts';
import { PrivateWatchlistOutcomes } from './lib/server/v03/private-watchlist-outcomes.ts';
import { PrivateWatchlistSchedule } from './lib/server/v03/watchlist-schedule.ts';

interface WatchlistAnalysisMessage {
	jobId: string;
}

type WatchlistAnalysisEnv = Pick<Cloudflare.Env, 'DB' | 'HISTORY'> & {
	WATCHLIST_ANALYSIS_MODE?: string;
	WATCHLIST_OUTCOMES_MODE?: string;
	WATCHLIST_ALERTS_MODE?: string;
	WATCHLIST_ANALYSIS_JOBS: Queue<WatchlistAnalysisMessage>;
};

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const readyLimit = 10;

function readJobId(body: unknown): string | null {
	if (
		!body ||
		typeof body !== 'object' ||
		!('jobId' in body) ||
		!Object.hasOwn(body, 'jobId') ||
		Object.keys(body).length !== 1
	) {
		return null;
	}
	return typeof body.jobId === 'string' && jobIdPattern.test(body.jobId) ? body.jobId : null;
}

export function createWatchlistAnalysisWorker({ now = Date.now }: { now?: () => number } = {}) {
	return {
		async scheduled(controller, env) {
			const outcome =
				env.WATCHLIST_OUTCOMES_MODE === 'enabled'
					? new PrivateWatchlistOutcomes(env.DB, env.HISTORY, { now }).advance().catch(() => {
							console.warn({ event: 'watchlist_outcomes_schedule_failed' });
						})
					: undefined;
			const alert =
				env.WATCHLIST_ALERTS_MODE === 'enabled'
					? new PrivateWatchlistAlerts(env.DB, env.HISTORY, { now }).advance().catch(() => {
							console.warn({ event: 'watchlist_alerts_schedule_failed' });
						})
					: undefined;
			try {
				if (env.WATCHLIST_ANALYSIS_MODE !== 'enabled') return;
				const schedule = new PrivateWatchlistSchedule(env.DB, env.HISTORY, { now });
				const session = scheduledScanDate('JP', controller.scheduledTime);
				if (session) await schedule.ensure(session);
				const jobs = await schedule.listReady(readyLimit);
				if (jobs.length) {
					await env.WATCHLIST_ANALYSIS_JOBS.sendBatch(
						jobs.map(({ id }) => ({ body: { jobId: id } }))
					);
				}
			} catch {
				throw new Error('Watchlist preparation schedule failed');
			} finally {
				await Promise.all([outcome, alert]);
			}
		},
		async queue(batch, env) {
			if (env.WATCHLIST_ANALYSIS_MODE !== 'enabled') {
				batch.ackAll();
				return;
			}
			const schedule = new PrivateWatchlistSchedule(env.DB, env.HISTORY, { now });
			for (const message of batch.messages) {
				const jobId = readJobId(message.body);
				if (jobId === null) {
					message.ack();
					continue;
				}
				try {
					const progress = await schedule.advance(jobId);
					if (
						progress &&
						(progress.status === 'waiting' || progress.status === 'preparing') &&
						progress.availableAt <= now()
					) {
						await env.WATCHLIST_ANALYSIS_JOBS.send({ jobId });
					}
					// Cron recovers delayed, leased, or previously unsent persisted work.
					message.ack();
				} catch {
					console.warn({ event: 'watchlist_analysis_queue_retry' });
					message.retry();
				}
			}
		}
	} satisfies ExportedHandler<WatchlistAnalysisEnv, unknown>;
}

export default createWatchlistAnalysisWorker();
