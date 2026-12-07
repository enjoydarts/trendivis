import type { PasskeySession } from '../passkeys.ts';
import {
	LiveAlertConfiguration,
	type LiveAlertPolicy
} from './private-watchlist-live-configuration.ts';
import { isTelegramBotToken, isTelegramChatId } from './private-watchlist-telegram-transport.ts';

const configurationErrors = {
	stale_destination: [
		409,
		'The Telegram destination changed. Refresh and review the current destination.'
	],
	fresh_passkey_required: [401, 'Sign in with a passkey again to manage Telegram alerts'],
	telegram_destination_invalid: [400, 'Enter a valid Telegram bot token and numeric chat ID'],
	telegram_policy_invalid: [
		400,
		'Choose valid Telegram alert settings and confirm sharing permission'
	],
	telegram_vault_unavailable: [503, 'The Telegram credential store is unavailable']
} as const;

export class TelegramAlertConfigurationError extends Error {
	readonly code: keyof typeof configurationErrors;
	readonly status: 400 | 401 | 409 | 503;

	constructor(code: keyof typeof configurationErrors) {
		const [status, message] = configurationErrors[code];
		super(message);
		this.name = 'TelegramAlertConfigurationError';
		this.code = code;
		this.status = status;
	}
}

interface TelegramDestination {
	botToken: string;
	chatId: string;
}

function validDestination(value: unknown): value is TelegramDestination {
	if (!value || typeof value !== 'object') return false;
	const { botToken, chatId } = value as Partial<TelegramDestination>;
	return isTelegramBotToken(botToken) && isTelegramChatId(chatId);
}

export class TelegramAlertConfiguration {
	private readonly configuration: LiveAlertConfiguration;

	constructor(db: D1Database, key: CryptoKey | null, now = Date.now) {
		this.configuration = new LiveAlertConfiguration(db, key, {
			channel: 'telegram',
			additionalData: 'trendivis.private_watchlist.telegram_destination.v1',
			error: (kind) =>
				new TelegramAlertConfigurationError(
					kind === 'fresh_passkey_required' || kind === 'stale_destination'
						? kind
						: `telegram_${kind}`
				),
			now
		});
	}

	status() {
		return this.configuration.status();
	}

	async active(): Promise<
		(TelegramDestination & { revision: number; credentialVersion: number }) | null
	> {
		const active = await this.configuration.active();
		if (!active) return null;
		try {
			const destination: unknown = JSON.parse(active.plaintext);
			if (!validDestination(destination)) throw new Error('Invalid encrypted Telegram destination');
			const { botToken, chatId } = destination;
			return {
				botToken,
				chatId,
				revision: active.revision,
				credentialVersion: active.credentialVersion
			};
		} catch {
			throw new TelegramAlertConfigurationError('telegram_vault_unavailable');
		}
	}

	async saveDestination(value: TelegramDestination, session: PasskeySession): Promise<void> {
		if (!validDestination(value))
			throw new TelegramAlertConfigurationError('telegram_destination_invalid');
		const { botToken, chatId } = value;
		await this.configuration.save(JSON.stringify({ botToken, chatId }), session);
	}

	removeDestination(session: PasskeySession): Promise<void> {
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
