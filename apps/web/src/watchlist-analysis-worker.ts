import { configuredAuthOrigin } from './lib/server/auth.ts';
import { withD1Usage } from './lib/server/d1-usage.ts';
import { scheduledScanDate } from './lib/server/market-scan-schedule.ts';
import { loadMarketVaultKey } from './lib/server/market-vault.ts';
import { PrivateWatchlistAvailability } from './lib/server/v03/private-watchlist-availability.ts';
import { PrivateWatchlistDiscordAlerts } from './lib/server/v03/private-watchlist-discord-alerts.ts';
import { PrivateWatchlistEmailAlerts } from './lib/server/v03/private-watchlist-email-alerts.ts';
import { isLiveAlertOrigin } from './lib/server/v03/private-watchlist-live-transport.ts';
import { PrivateWatchlistOutcomes } from './lib/server/v03/private-watchlist-outcomes.ts';
import { PrivateWatchlistTelegramAlerts } from './lib/server/v03/private-watchlist-telegram-alerts.ts';
import { PrivateWatchlistWebhookAlerts } from './lib/server/v03/private-watchlist-webhook-alerts.ts';
import type { WatchlistWebhookBinding } from './lib/server/v03/private-watchlist-webhook-transport.ts';
import { PrivateWatchlistSchedule } from './lib/server/v03/watchlist-schedule.ts';

interface WatchlistAnalysisMessage {
	jobId: string;
}

type WatchlistAnalysisEnv = Pick<Cloudflare.Env, 'DB' | 'HISTORY'> & {
	D1_USAGE?: AnalyticsEngineDataset;
	WATCHLIST_ANALYSIS_MODE?: string;
	WATCHLIST_OUTCOMES_MODE?: string;
	WATCHLIST_ALERTS_MODE?: string;
	WATCHLIST_EMAIL?: SendEmail;
	WATCHLIST_WEBHOOK_RECEIVER?: WatchlistWebhookBinding;
	WATCHLIST_WEBHOOK_TARGET?: string;
	AUTH_ORIGIN?: string;
	MARKET_DATA_VAULT_KEY?: string;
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

export function createWatchlistAnalysisWorker(options: { now?: () => number } = {}) {
	const now = options.now ?? Date.now;
	const worker = {
		async scheduled(controller, env) {
			const outcome =
				env.WATCHLIST_OUTCOMES_MODE === 'enabled'
					? Promise.allSettled([
							new PrivateWatchlistOutcomes(env.DB, env.HISTORY, options).advance(),
							new PrivateWatchlistAvailability(env.DB, now).reconcile()
						]).then((work) => {
							if (work.some(({ status }) => status === 'rejected'))
								console.warn({ event: 'watchlist_outcomes_schedule_failed' });
						})
					: undefined;
			const origin = isLiveAlertOrigin(env.AUTH_ORIGIN)
				? configuredAuthOrigin(env.AUTH_ORIGIN)
				: null;
			const liveAlerts =
				env.WATCHLIST_ALERTS_MODE === 'enabled' && origin && env.MARKET_DATA_VAULT_KEY
					? loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY).then(async (key) => {
							if (!key) return;
							const settings = { key, origin, now };
							const [discord, telegram, email, webhook] = await Promise.allSettled([
								new PrivateWatchlistDiscordAlerts(env.DB, env.HISTORY, settings).advance(),
								new PrivateWatchlistTelegramAlerts(env.DB, env.HISTORY, settings).advance(),
								new PrivateWatchlistEmailAlerts(env.DB, env.HISTORY, {
									...settings,
									binding: env.WATCHLIST_EMAIL
								}).advance(),
								new PrivateWatchlistWebhookAlerts(env.DB, env.HISTORY, {
									...settings,
									binding: env.WATCHLIST_WEBHOOK_RECEIVER,
									target: env.WATCHLIST_WEBHOOK_TARGET
								}).advance()
							]);
							if (discord.status === 'rejected')
								console.warn({ event: 'watchlist_discord_schedule_failed' });
							if (telegram.status === 'rejected')
								console.warn({ event: 'watchlist_telegram_schedule_failed' });
							if (email.status === 'rejected')
								console.warn({ event: 'watchlist_email_schedule_failed' });
							if (webhook.status === 'rejected')
								console.warn({ event: 'watchlist_webhook_schedule_failed' });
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
				await Promise.all([outcome, liveAlerts]);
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
	return {
		scheduled(controller, env) {
			return withD1Usage(env, 'watchlist.cron', (bindings) =>
				worker.scheduled(controller, bindings)
			);
		},
		queue(batch, env) {
			return withD1Usage(env, 'watchlist.queue', (bindings) => worker.queue(batch, bindings));
		}
	} satisfies ExportedHandler<WatchlistAnalysisEnv, unknown>;
}

export default createWatchlistAnalysisWorker();
