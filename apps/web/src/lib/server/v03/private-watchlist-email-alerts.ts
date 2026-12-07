import type { AnalysisBucket } from './artifacts.ts';
import { EmailAlertConfiguration } from './private-watchlist-email-configuration.ts';
import {
	isWatchlistEmailBinding,
	sendEmailAlert,
	type WatchlistEmailBinding
} from './private-watchlist-email-transport.ts';
import {
	PrivateWatchlistLiveAlerts,
	type PrivateLiveAlertOptions
} from './private-watchlist-live-alerts.ts';

interface EmailDestination {
	from: string;
	to: string;
}

export class PrivateWatchlistEmailAlerts extends PrivateWatchlistLiveAlerts<
	'email',
	EmailDestination
> {
	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		options: Omit<PrivateLiveAlertOptions, 'fetchImpl' | 'transportReady'> & {
			binding?: WatchlistEmailBinding | null;
		}
	) {
		const configuration = new EmailAlertConfiguration(db, options.key, options.now);
		const binding = isWatchlistEmailBinding(options.binding) ? options.binding : null;
		super(
			db,
			bucket,
			'email',
			{
				status: () => configuration.status(),
				async active() {
					const value = await configuration.active();
					if (!value) return null;
					const { from, to, revision, credentialVersion } = value;
					return { credentials: { from, to }, revision, credentialVersion };
				}
			},
			async (destination, payload, origin) =>
				binding ? sendEmailAlert({ ...destination, payload, origin, binding }) : { kind: 'failed' },
			{ ...options, transportReady: binding !== null }
		);
	}
}
