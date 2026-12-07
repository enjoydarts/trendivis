import type { AnalysisBucket } from './artifacts.ts';
import { TelegramAlertConfiguration } from './private-watchlist-telegram-configuration.ts';
import { sendTelegramAlert } from './private-watchlist-telegram-transport.ts';
import {
	PrivateWatchlistLiveAlerts,
	type PrivateLiveAlertOptions
} from './private-watchlist-live-alerts.ts';

interface TelegramDestination {
	botToken: string;
	chatId: string;
}

export class PrivateWatchlistTelegramAlerts extends PrivateWatchlistLiveAlerts<
	'telegram',
	TelegramDestination
> {
	constructor(db: D1Database, bucket: AnalysisBucket, options: PrivateLiveAlertOptions) {
		const configuration = new TelegramAlertConfiguration(db, options.key, options.now);
		super(
			db,
			bucket,
			'telegram',
			{
				status: () => configuration.status(),
				async active() {
					const value = await configuration.active();
					if (!value) return null;
					const { botToken, chatId, revision, credentialVersion } = value;
					return { credentials: { botToken, chatId }, revision, credentialVersion };
				}
			},
			(destination, payload, origin, fetchImpl) =>
				sendTelegramAlert({ ...destination, payload, origin, fetchImpl }),
			options
		);
	}
}
