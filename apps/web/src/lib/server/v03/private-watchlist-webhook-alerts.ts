import type { AnalysisBucket } from './artifacts.ts';
import {
	PrivateWatchlistLiveAlerts,
	type PrivateLiveAlertOptions
} from './private-watchlist-live-alerts.ts';
import { WebhookAlertConfiguration } from './private-watchlist-webhook-configuration.ts';
import {
	isWatchlistWebhookBinding,
	sendWebhookAlert,
	type WatchlistWebhookBinding
} from './private-watchlist-webhook-transport.ts';
import { isWatchlistWebhookTarget } from './private-watchlist-webhook-wire.ts';

interface WebhookDestination {
	target: string;
	secret: string;
}

export class PrivateWatchlistWebhookAlerts extends PrivateWatchlistLiveAlerts<
	'webhook',
	WebhookDestination
> {
	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		options: Omit<PrivateLiveAlertOptions, 'fetchImpl' | 'transportReady'> & {
			binding?: WatchlistWebhookBinding | null;
			target?: string;
		}
	) {
		const configuration = new WebhookAlertConfiguration(db, options.key, options.now);
		const binding = isWatchlistWebhookBinding(options.binding) ? options.binding : null;
		const target = isWatchlistWebhookTarget(options.target) ? options.target : undefined;
		super(
			db,
			bucket,
			'webhook',
			{
				status: () => configuration.status(target),
				async active() {
					const value = await configuration.active(target);
					if (!value) return null;
					const { target: savedTarget, secret, revision, credentialVersion } = value;
					return { credentials: { target: savedTarget, secret }, revision, credentialVersion };
				}
			},
			async (destination, payload, issuer, _fetch, attempt) =>
				binding
					? sendWebhookAlert({ ...destination, ...attempt, payload, issuer, binding })
					: { kind: 'failed' },
			{ ...options, transportReady: binding !== null && target !== undefined }
		);
	}
}
