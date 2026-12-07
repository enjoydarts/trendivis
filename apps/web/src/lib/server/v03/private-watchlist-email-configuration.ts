import type { PasskeySession } from '../passkeys.ts';
import { isWatchlistEmailMailbox } from './private-watchlist-email-transport.ts';
import {
	LiveAlertConfiguration,
	type LiveAlertPolicy
} from './private-watchlist-live-configuration.ts';

const configurationErrors = {
	stale_destination: [
		409,
		'The email destination changed. Refresh and review the current destination.'
	],
	fresh_passkey_required: [401, 'Sign in with a passkey again to manage email alerts'],
	email_destination_invalid: [400, 'Enter a valid sender mailbox and a single recipient mailbox'],
	email_policy_invalid: [400, 'Choose valid email alert settings and confirm sharing permission'],
	email_vault_unavailable: [503, 'The email credential store is unavailable']
} as const;

export class EmailAlertConfigurationError extends Error {
	readonly code: keyof typeof configurationErrors;
	readonly status: 400 | 401 | 409 | 503;

	constructor(code: keyof typeof configurationErrors) {
		const [status, message] = configurationErrors[code];
		super(message);
		this.name = 'EmailAlertConfigurationError';
		this.code = code;
		this.status = status;
	}
}

interface EmailDestination {
	from: string;
	to: string;
}

function validDestination(value: unknown): value is EmailDestination {
	if (!value || typeof value !== 'object') return false;
	const { from, to } = value as Partial<EmailDestination>;
	return isWatchlistEmailMailbox(from) && isWatchlistEmailMailbox(to);
}

export class EmailAlertConfiguration {
	private readonly configuration: LiveAlertConfiguration;

	constructor(db: D1Database, key: CryptoKey | null, now = Date.now) {
		this.configuration = new LiveAlertConfiguration(db, key, {
			channel: 'email',
			additionalData: 'trendivis.private_watchlist.email_destination.v1',
			error: (kind) =>
				new EmailAlertConfigurationError(
					kind === 'fresh_passkey_required' || kind === 'stale_destination' ? kind : `email_${kind}`
				),
			now
		});
	}

	status() {
		return this.configuration.status();
	}

	async active(): Promise<
		(EmailDestination & { revision: number; credentialVersion: number }) | null
	> {
		const active = await this.configuration.active();
		if (!active) return null;
		try {
			const destination: unknown = JSON.parse(active.plaintext);
			if (!validDestination(destination)) throw new Error('Invalid encrypted email destination');
			const { from, to } = destination;
			return {
				from,
				to,
				revision: active.revision,
				credentialVersion: active.credentialVersion
			};
		} catch {
			throw new EmailAlertConfigurationError('email_vault_unavailable');
		}
	}

	async saveDestination(value: EmailDestination, session: PasskeySession): Promise<void> {
		if (!validDestination(value))
			throw new EmailAlertConfigurationError('email_destination_invalid');
		const { from, to } = value;
		await this.configuration.save(JSON.stringify({ from, to }), session);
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
