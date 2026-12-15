import type { PasskeySession } from './passkeys.ts';
import {
	MARKET_VAULT_FRESH_DURATION_MS,
	MARKET_VAULT_FRESH_SESSION_SQL,
	MarketVaultError,
	loadMarketVaultKey
} from './market-vault.ts';

type LogoDevSource = 'database' | 'environment' | 'none';
export interface LogoDevStatus {
	configured: boolean;
	source: LogoDevSource;
}
interface CredentialRow {
	state: 'stored' | 'cleared';
	format_version: number | null;
	nonce: number[] | null;
	ciphertext: number[] | null;
}
const formatVersion = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const aad = encoder.encode(`trendivis.logo_dev_credentials.v${formatVersion}`);
const isPublishableKey = (value: unknown): value is string =>
	typeof value === 'string' && /^pk_[\x21-\x7e]{1,509}$/.test(value);

async function row(db: D1Database): Promise<CredentialRow | null> {
	return db
		.prepare(
			'SELECT state, format_version, nonce, ciphertext FROM logo_dev_credentials WHERE id = 1'
		)
		.first<CredentialRow>();
}

export async function logoDevCredentialStatus(
	db: D1Database,
	environmentKey?: string
): Promise<LogoDevStatus> {
	try {
		const credential = await row(db);
		if (credential?.state === 'stored') return { configured: true, source: 'database' };
		if (credential?.state === 'cleared') return { configured: false, source: 'none' };
		return isPublishableKey(environmentKey)
			? { configured: true, source: 'environment' }
			: { configured: false, source: 'none' };
	} catch {
		throw new MarketVaultError('vault_unavailable');
	}
}

export async function resolveLogoDevPublishableKey(
	db?: D1Database,
	vaultKey?: string,
	environmentKey?: string
): Promise<string | undefined> {
	if (!db) return isPublishableKey(environmentKey) ? environmentKey : undefined;
	try {
		const credential = await row(db);
		if (!credential) return isPublishableKey(environmentKey) ? environmentKey : undefined;
		if (
			credential.state !== 'stored' ||
			credential.format_version !== formatVersion ||
			!credential.nonce ||
			!credential.ciphertext
		)
			return undefined;
		const key = await loadMarketVaultKey(vaultKey);
		if (!key) return undefined;
		const plaintext = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: Uint8Array.from(credential.nonce), additionalData: aad },
			key,
			Uint8Array.from(credential.ciphertext)
		);
		const value = decoder.decode(plaintext);
		return isPublishableKey(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export class LogoDevVault {
	private readonly db: D1Database;
	private readonly key: CryptoKey;

	constructor(db: D1Database, key: CryptoKey) {
		this.db = db;
		this.key = key;
	}

	async save(apiKey: string, session: PasskeySession): Promise<void> {
		if (!isPublishableKey(apiKey)) throw new MarketVaultError('vault_unavailable');
		try {
			const nonce = crypto.getRandomValues(new Uint8Array(12));
			const ciphertext = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv: nonce, additionalData: aad },
				this.key,
				encoder.encode(apiKey)
			);
			const result = await this.db
				.prepare(
					`INSERT INTO logo_dev_credentials (id, state, format_version, nonce, ciphertext)
				SELECT 1, 'stored', ?, ?, ? WHERE EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
				ON CONFLICT(id) DO UPDATE SET state='stored', format_version=excluded.format_version, nonce=excluded.nonce, ciphertext=excluded.ciphertext`
				)
				.bind(
					formatVersion,
					nonce.buffer,
					ciphertext,
					session.tokenHash,
					MARKET_VAULT_FRESH_DURATION_MS
				)
				.run();
			if (!result.meta.changes) throw new MarketVaultError('fresh_passkey_required');
		} catch (error) {
			if (error instanceof MarketVaultError) throw error;
			throw new MarketVaultError('vault_unavailable');
		}
	}

	async remove(session: PasskeySession): Promise<void> {
		try {
			const result = await this.db
				.prepare(
					`INSERT INTO logo_dev_credentials (id, state, format_version, nonce, ciphertext)
				SELECT 1, 'cleared', NULL, NULL, NULL WHERE EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
				ON CONFLICT(id) DO UPDATE SET state='cleared', format_version=NULL, nonce=NULL, ciphertext=NULL`
				)
				.bind(session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS)
				.run();
			if (!result.meta.changes) throw new MarketVaultError('fresh_passkey_required');
		} catch (error) {
			if (error instanceof MarketVaultError) throw error;
			throw new MarketVaultError('vault_unavailable');
		}
	}
}
