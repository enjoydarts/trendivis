import type { PasskeySession } from '../passkeys.ts';
import {
	isWatchlistWebhookSecret,
	isWatchlistWebhookTarget
} from './private-watchlist-webhook-wire.ts';
import {
	LiveAlertConfiguration,
	type LiveAlertPolicy
} from './private-watchlist-live-configuration.ts';

const configurationErrors = {
	stale_destination: [
		409,
		'The webhook destination changed. Refresh and review the current destination.'
	],
	fresh_passkey_required: [401, 'Sign in with a passkey again to manage webhook alerts'],
	webhook_destination_invalid: [400, 'Enter a valid installed target and signing key'],
	webhook_policy_invalid: [
		400,
		'Choose valid webhook alert settings and confirm sharing permission'
	],
	webhook_vault_unavailable: [503, 'The webhook credential store is unavailable']
} as const;

export class WebhookAlertConfigurationError extends Error {
	readonly code: keyof typeof configurationErrors;
	readonly status: 400 | 401 | 409 | 503;

	constructor(code: keyof typeof configurationErrors) {
		const [status, message] = configurationErrors[code];
		super(message);
		this.name = 'WebhookAlertConfigurationError';
		this.code = code;
		this.status = status;
	}
}

interface WebhookDestination {
	target: string;
	secret: string;
}

function validDestination(value: unknown): value is WebhookDestination {
	if (!value || typeof value !== 'object') return false;
	const { target, secret } = value as Partial<WebhookDestination>;
	return isWatchlistWebhookTarget(target) && isWatchlistWebhookSecret(secret);
}

export class WebhookAlertConfiguration {
	private readonly configuration: LiveAlertConfiguration;

	constructor(db: D1Database, key: CryptoKey | null, now = Date.now) {
		this.configuration = new LiveAlertConfiguration(db, key, {
			channel: 'webhook',
			additionalData: 'trendivis.private_watchlist.webhook_destination.v1',
			error: (kind) =>
				new WebhookAlertConfigurationError(
					kind === 'fresh_passkey_required' || kind === 'stale_destination'
						? kind
						: `webhook_${kind}`
				),
			now
		});
	}

	status(expectedTarget?: string) {
		return this.configuration.status(expectedTarget);
	}

	async active(
		expectedTarget?: string
	): Promise<(WebhookDestination & { revision: number; credentialVersion: number }) | null> {
		const active = await this.configuration.active(expectedTarget);
		if (!active) return null;
		try {
			const destination: unknown = JSON.parse(active.plaintext);
			if (!validDestination(destination)) throw new Error('Invalid encrypted webhook destination');
			const { target, secret } = destination;
			if (expectedTarget !== undefined && target !== expectedTarget) return null;
			return {
				target,
				secret,
				revision: active.revision,
				credentialVersion: active.credentialVersion
			};
		} catch {
			throw new WebhookAlertConfigurationError('webhook_vault_unavailable');
		}
	}

	async saveDestination(value: WebhookDestination, session: PasskeySession): Promise<void> {
		if (!validDestination(value))
			throw new WebhookAlertConfigurationError('webhook_destination_invalid');
		const { target, secret } = value;
		await this.configuration.save(JSON.stringify({ target, secret }), session, target);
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
