import type { AnalysisBucket } from './artifacts.ts';
import { DiscordAlertConfiguration } from './private-watchlist-discord-configuration.ts';
import { sendDiscordAlert } from './private-watchlist-discord-transport.ts';
import {
	PrivateWatchlistLiveAlerts,
	type PrivateLiveAlertOptions
} from './private-watchlist-live-alerts.ts';

export class PrivateWatchlistDiscordAlerts extends PrivateWatchlistLiveAlerts<'discord', string> {
	constructor(db: D1Database, bucket: AnalysisBucket, options: PrivateLiveAlertOptions) {
		const configuration = new DiscordAlertConfiguration(db, options.key, options.now);
		super(
			db,
			bucket,
			'discord',
			{
				status: () => configuration.status(),
				async active() {
					const value = await configuration.active();
					return (
						value && {
							credentials: value.webhookUrl,
							revision: value.revision,
							credentialVersion: value.webhookVersion
						}
					);
				}
			},
			(webhookUrl, payload, origin, fetchImpl) =>
				sendDiscordAlert({ webhookUrl, payload, origin, fetchImpl }),
			options
		);
	}
}
