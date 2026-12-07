import type { PasskeySession } from '../passkeys.ts';
import { isDiscordWebhookUrl } from './private-watchlist-discord-transport.ts';
import {
	LiveAlertConfiguration,
	type LiveAlertPolicy
} from './private-watchlist-live-configuration.ts';

const configurationErrors = {
	stale_destination: [
		409,
		'The Discord destination changed. Refresh and review the current destination.'
	],
	fresh_passkey_required: [401, 'Sign in with a passkey again to manage Discord alerts'],
	discord_webhook_invalid: [400, 'Enter a valid Discord webhook URL'],
	discord_policy_invalid: [
		400,
		'Choose valid Discord alert settings and confirm sharing permission'
	],
	discord_vault_unavailable: [503, 'The Discord credential store is unavailable']
} as const;

export class DiscordAlertConfigurationError extends Error {
	readonly code: keyof typeof configurationErrors;
	readonly status: 400 | 401 | 409 | 503;

	constructor(code: keyof typeof configurationErrors) {
		const [status, message] = configurationErrors[code];
		super(message);
		this.name = 'DiscordAlertConfigurationError';
		this.code = code;
		this.status = status;
	}
}

export class DiscordAlertConfiguration {
	private readonly configuration: LiveAlertConfiguration;

	constructor(db: D1Database, key: CryptoKey | null, now = Date.now) {
		this.configuration = new LiveAlertConfiguration(db, key, {
			channel: 'discord',
			additionalData: 'trendivis.private_watchlist.discord_webhook.v1',
			error: (kind) =>
				new DiscordAlertConfigurationError(
					kind === 'fresh_passkey_required' || kind === 'stale_destination'
						? kind
						: `discord_${kind}`
				),
			now
		});
	}

	status() {
		return this.configuration.status();
	}

	async active(): Promise<{ webhookUrl: string; revision: number; webhookVersion: number } | null> {
		const active = await this.configuration.active();
		if (!active) return null;
		if (!isDiscordWebhookUrl(active.plaintext))
			throw new DiscordAlertConfigurationError('discord_vault_unavailable');
		return {
			webhookUrl: active.plaintext,
			revision: active.revision,
			webhookVersion: active.credentialVersion
		};
	}

	async saveWebhook(value: string, session: PasskeySession): Promise<void> {
		if (!isDiscordWebhookUrl(value))
			throw new DiscordAlertConfigurationError('discord_webhook_invalid');
		await this.configuration.save(value, session);
	}

	removeWebhook(session: PasskeySession): Promise<void> {
		return this.configuration.remove(session);
	}

	configure(
		policy: LiveAlertPolicy,
		session: PasskeySession,
		expectedCredentialVersion: number
	): Promise<void> {
		return this.configuration.configure(policy, session, expectedCredentialVersion);
	}
}
