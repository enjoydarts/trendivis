import { MARKET_VAULT_FRESH_DURATION_MS, MARKET_VAULT_FRESH_SESSION_SQL } from '../market-vault.ts';
import type { PasskeySession } from '../passkeys.ts';
import {
	PRIVATE_ALERT_DAILY_LIMIT_MAX,
	isPrivateWatchlistAlertCadence,
	privateAlertLocations,
	type PrivateLiveAlertDestination,
	type PrivateWatchlistAlertCadence
} from './private-watchlist-alert-store.ts';

const formatVersion = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const credentialPresent = `format_version = ${formatVersion} AND length(nonce) = 12 AND length(ciphertext) > 16`;

type LiveAlertConfigurationFailure =
	'fresh_passkey_required' | 'policy_invalid' | 'stale_destination' | 'vault_unavailable';

export type LiveAlertPolicy = {
	enabled: boolean;
	sharingAllowed: boolean;
	dailyLimit: number;
	cadence?: PrivateWatchlistAlertCadence;
};

export interface LiveAlertPolicyStatus {
	configured: boolean;
	enabled: boolean;
	sharingAllowed: boolean;
	dailyLimit: number;
	cadence: PrivateWatchlistAlertCadence;
	activatedAt: string | null;
	rateLimitedUntil: string | null;
	credentialVersion: number;
	targetMatches?: boolean;
}

interface LivePolicyStatusRow extends Omit<
	LiveAlertPolicyStatus,
	'configured' | 'enabled' | 'sharingAllowed' | 'targetMatches'
> {
	configured: number | null;
	enabled: number;
	sharingAllowed: number;
	targetMatches?: number | null;
}

interface ConfigurationCheck {
	fresh: number;
	credentialVersion: number | null;
}

interface ActiveLivePolicy {
	nonce: number[];
	ciphertext: number[];
	revision: number;
	credentialVersion: number;
}

export class LiveAlertConfiguration {
	private readonly db: D1Database;
	private readonly key: CryptoKey | null;
	private readonly now: () => number;
	private readonly location: (typeof privateAlertLocations)[PrivateLiveAlertDestination];
	private readonly additionalData: Uint8Array<ArrayBuffer>;
	private readonly error: (kind: LiveAlertConfigurationFailure) => Error;

	constructor(
		db: D1Database,
		key: CryptoKey | null,
		options: {
			channel: PrivateLiveAlertDestination;
			additionalData: string;
			error: (kind: LiveAlertConfigurationFailure) => Error;
			now?: () => number;
		}
	) {
		this.db = db;
		this.key = key;
		this.now = options.now ?? Date.now;
		this.location = privateAlertLocations[options.channel];
		this.additionalData = encoder.encode(options.additionalData);
		this.error = options.error;
	}

	async status(expectedTarget?: string): Promise<LiveAlertPolicyStatus> {
		const targetColumn = this.targetColumn;
		const checkTarget = targetColumn !== null && expectedTarget !== undefined;
		try {
			const row = await this.db
				.prepare(
					`SELECT (${credentialPresent}) AS configured, enabled, sharing_allowed AS sharingAllowed,
					daily_limit AS dailyLimit, cadence, activated_at AS activatedAt, rate_limited_until AS rateLimitedUntil,
					${this.location.credentialVersion} AS credentialVersion
					${checkTarget ? `, ${targetColumn} = ? AS targetMatches` : ''}
				FROM ${this.location.policy} WHERE id = 1`
				)
				.bind(...(checkTarget ? [expectedTarget] : []))
				.first<LivePolicyStatusRow>();
			if (!row) throw new Error('Live alert policy missing');
			return {
				configured: Boolean(row.configured),
				enabled: Boolean(row.enabled),
				sharingAllowed: Boolean(row.sharingAllowed),
				dailyLimit: row.dailyLimit,
				cadence: row.cadence,
				activatedAt: row.activatedAt,
				rateLimitedUntil: row.rateLimitedUntil,
				credentialVersion: row.credentialVersion,
				...(checkTarget ? { targetMatches: Boolean(row.targetMatches) } : {})
			};
		} catch {
			throw this.error('vault_unavailable');
		}
	}

	async active(expectedTarget?: string): Promise<{
		plaintext: string;
		revision: number;
		credentialVersion: number;
	} | null> {
		const targetColumn = this.targetColumn;
		const checkTarget = targetColumn !== null && expectedTarget !== undefined;
		try {
			const row = await this.db
				.prepare(
					`SELECT nonce,ciphertext,revision,${this.location.credentialVersion} AS credentialVersion
				FROM ${this.location.policy}
				WHERE id = 1 AND enabled = 1 AND sharing_allowed = 1 AND ${credentialPresent}
				${checkTarget ? `AND ${targetColumn} = ?` : ''}`
				)
				.bind(...(checkTarget ? [expectedTarget] : []))
				.first<ActiveLivePolicy>();
			if (!row) return null;
			if (!this.key) throw new Error('Live alert vault key missing');
			const bytes = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: Uint8Array.from(row.nonce), additionalData: this.additionalData },
				this.key,
				Uint8Array.from(row.ciphertext)
			);
			return {
				plaintext: decoder.decode(bytes),
				revision: row.revision,
				credentialVersion: row.credentialVersion
			};
		} catch {
			throw this.error('vault_unavailable');
		}
	}

	private get targetColumn() {
		return 'targetColumn' in this.location ? this.location.targetColumn : null;
	}

	async save(value: string, session: PasskeySession, targetId?: string): Promise<void> {
		const targetColumn = this.targetColumn;
		if (targetColumn && !targetId) throw this.error('policy_invalid');
		if (!this.key) throw this.error('vault_unavailable');
		const nonce = crypto.getRandomValues(new Uint8Array(12));
		let ciphertext: ArrayBuffer;
		try {
			ciphertext = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv: nonce, additionalData: this.additionalData },
				this.key,
				encoder.encode(value)
			);
		} catch {
			throw this.error('vault_unavailable');
		}
		await this.mutate(
			`format_version = ?, nonce = ?, ciphertext = ?, enabled = 0, sharing_allowed = 0,
				activated_at = NULL, rate_limited_until = NULL, ${this.location.credentialVersion} = ${this.location.credentialVersion} + 1
				${targetColumn ? `, ${targetColumn} = ?` : ''}`,
			[formatVersion, nonce.buffer, ciphertext, ...(targetColumn ? [targetId] : [])],
			session,
			true
		);
	}

	async remove(session: PasskeySession): Promise<void> {
		const targetColumn = this.targetColumn;
		await this.mutate(
			`format_version = NULL, nonce = NULL, ciphertext = NULL, enabled = 0, sharing_allowed = 0,
				activated_at = NULL, rate_limited_until = NULL, ${this.location.credentialVersion} = ${this.location.credentialVersion} + 1
				${targetColumn ? `, ${targetColumn} = NULL` : ''}`,
			[],
			session,
			true
		);
	}

	async configure(
		{ enabled, sharingAllowed, dailyLimit, cadence }: LiveAlertPolicy,
		session: PasskeySession,
		expectedCredentialVersion: number
	): Promise<void> {
		if (
			!Number.isSafeInteger(expectedCredentialVersion) ||
			expectedCredentialVersion < 0 ||
			typeof enabled !== 'boolean' ||
			typeof sharingAllowed !== 'boolean' ||
			(enabled && !sharingAllowed) ||
			!Number.isSafeInteger(dailyLimit) ||
			dailyLimit < 1 ||
			dailyLimit > PRIVATE_ALERT_DAILY_LIMIT_MAX ||
			(cadence !== undefined && !isPrivateWatchlistAlertCadence(cadence))
		)
			throw this.error('policy_invalid');
		if (enabled && !this.key) throw this.error('vault_unavailable');
		const appClock = '?';
		const activation =
			this.now === Date.now ? `max(${appClock}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` : appClock;
		const afterPrevious = "strftime('%Y-%m-%dT%H:%M:%fZ', activated_at, '+0.001 seconds')";
		await this.mutate(
			`activated_at = CASE
				WHEN ? = 1 AND (enabled = 0 OR cadence <> coalesce(?, cadence))
				THEN max(${activation}, coalesce(${afterPrevious}, ''))
				ELSE activated_at END,
				enabled = ?, sharing_allowed = ?, daily_limit = ?, cadence = coalesce(?, cadence)`,
			[
				Number(enabled),
				cadence ?? null,
				new Date(this.now()).toISOString(),
				Number(enabled),
				Number(sharingAllowed),
				dailyLimit,
				cadence ?? null
			],
			session,
			!enabled || cadence !== undefined,
			{ expectedCredentialVersion, requireCredential: enabled }
		);
	}

	private async mutate(
		update: string,
		values: unknown[],
		session: PasskeySession,
		suppress: boolean,
		settings?: { expectedCredentialVersion: number; requireCredential: boolean }
	) {
		let results: D1Result<ConfigurationCheck>[];
		const { policy, outbox, credentialVersion } = this.location;
		try {
			const fresh = [session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS];
			const statements = [
				this.db
					.prepare(
						`UPDATE ${policy} SET ${update}, revision = revision + 1
					WHERE id = 1 ${settings?.requireCredential ? `AND ${credentialPresent}` : ''}
					${settings ? `AND ${credentialVersion} = ?` : ''}
					AND EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})`
					)
					.bind(...values, ...(settings ? [settings.expectedCredentialVersion] : []), ...fresh)
			];
			if (suppress) {
				// Both statements run in one D1 transaction. Only this authenticated update can suppress work.
				statements.push(
					this.db.prepare(
						`UPDATE ${outbox} SET status = 'suppressed', reason = 'disabled',
						lease_token = NULL, lease_expires_at = NULL
					WHERE changes() = 1 AND status IN ('pending', 'leased')
						AND sending_at IS NULL AND digest_id IS NULL
						AND EXISTS (SELECT 1 FROM ${policy} AS policy WHERE policy.id = 1
							AND (policy.enabled = 0 OR (digest_day IS NOT NULL) <> (policy.cadence = 'daily_digest')))`
					)
				);
			}
			statements.push(
				this.db
					.prepare(
						`SELECT EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL}) AS fresh,
						(SELECT ${credentialVersion} FROM ${policy} WHERE id = 1) AS credentialVersion`
					)
					.bind(...fresh)
			);
			results = await this.db.batch<ConfigurationCheck>(statements);
		} catch {
			throw this.error('vault_unavailable');
		}
		if (results[0].meta.changes === 1) return;
		const check = results.at(-1)?.results[0];
		if (!check) throw this.error('vault_unavailable');
		if (!check.fresh) throw this.error('fresh_passkey_required');
		if (check.credentialVersion === null) throw this.error('vault_unavailable');
		if (settings && check.credentialVersion !== settings.expectedCredentialVersion)
			throw this.error('stale_destination');
		throw this.error(settings?.requireCredential ? 'policy_invalid' : 'vault_unavailable');
	}
}
