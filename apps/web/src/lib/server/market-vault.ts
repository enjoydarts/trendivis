import { PASSKEY_FRESH_MAX_AGE, type PasskeySession } from './passkeys.ts';

export type MarketVaultProvider = 'jquants' | 'eodhd';
export type MarketVaultStatus = Record<MarketVaultProvider, { configured: boolean }>;

export class MarketVaultError extends Error {
	readonly code: 'fresh_passkey_required' | 'vault_unavailable';
	readonly status: 401 | 503;

	constructor(code: MarketVaultError['code']) {
		super(
			code === 'fresh_passkey_required'
				? 'Sign in with a passkey again to manage provider keys'
				: 'The provider credential store is unavailable'
		);
		this.name = 'MarketVaultError';
		this.code = code;
		this.status = code === 'fresh_passkey_required' ? 401 : 503;
	}
}

interface CredentialRow {
	format_version: number;
	nonce: number[];
	ciphertext: number[];
}

const formatVersion = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const MARKET_VAULT_FRESH_DURATION_MS = PASSKEY_FRESH_MAX_AGE * 1000;

// Check the persisted session against the database clock in the same statement as the mutation.
const databaseTime = "round(unixepoch('subsec') * 1000)";
export const MARKET_VAULT_FRESH_SESSION_SQL = `SELECT 1 FROM passkey_sessions
	WHERE token_hash = ? AND expires_at > ${databaseTime} AND issued_at >= ${databaseTime} - ?`;

function additionalData(provider: MarketVaultProvider) {
	return encoder.encode(`trendivis.market_credentials.v${formatVersion}:${provider}`);
}

export async function loadMarketVaultKey(value?: string): Promise<CryptoKey | null> {
	if (typeof value !== 'string' || value.length !== 44) return null;
	try {
		const decoded = atob(value);
		if (decoded.length !== 32 || btoa(decoded) !== value) return null;
		const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
		return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
	} catch {
		return null;
	}
}

export class MarketVault {
	private readonly db: D1Database;
	private readonly key: CryptoKey;

	constructor(db: D1Database, key: CryptoKey) {
		this.db = db;
		this.key = key;
	}

	async status(): Promise<MarketVaultStatus> {
		try {
			const { results } = await this.db
				.prepare('SELECT provider FROM market_credentials')
				.all<{ provider: MarketVaultProvider }>();
			return {
				jquants: { configured: results.some(({ provider }) => provider === 'jquants') },
				eodhd: { configured: results.some(({ provider }) => provider === 'eodhd') }
			};
		} catch {
			throw new MarketVaultError('vault_unavailable');
		}
	}

	async read(provider: MarketVaultProvider): Promise<string | null> {
		try {
			const row = await this.db
				.prepare(
					'SELECT format_version, nonce, ciphertext FROM market_credentials WHERE provider = ?'
				)
				.bind(provider)
				.first<CredentialRow>();
			if (!row) return null;
			if (row.format_version !== formatVersion) throw new Error('Unsupported vault format');

			const plaintext = await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: Uint8Array.from(row.nonce),
					additionalData: additionalData(provider)
				},
				this.key,
				Uint8Array.from(row.ciphertext)
			);
			return decoder.decode(plaintext);
		} catch {
			throw new MarketVaultError('vault_unavailable');
		}
	}

	async save(
		provider: MarketVaultProvider,
		apiKey: string,
		session: PasskeySession
	): Promise<void> {
		let result: D1Result;
		try {
			const nonce = crypto.getRandomValues(new Uint8Array(12));
			const ciphertext = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv: nonce, additionalData: additionalData(provider) },
				this.key,
				encoder.encode(apiKey)
			);
			result = await this.db
				.prepare(
					`INSERT INTO market_credentials (provider, format_version, nonce, ciphertext)
					SELECT ?, ?, ?, ? WHERE EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
					ON CONFLICT(provider) DO UPDATE SET
						format_version = excluded.format_version,
						nonce = excluded.nonce,
						ciphertext = excluded.ciphertext`
				)
				.bind(
					provider,
					formatVersion,
					nonce.buffer,
					ciphertext,
					session.tokenHash,
					MARKET_VAULT_FRESH_DURATION_MS
				)
				.run();
		} catch {
			throw new MarketVaultError('vault_unavailable');
		}
		if (!result.meta.changes) throw new MarketVaultError('fresh_passkey_required');
	}

	async remove(provider: MarketVaultProvider, session: PasskeySession): Promise<void> {
		let result: D1Result[];
		try {
			result = await this.db.batch([
				this.db
					.prepare(
						`DELETE FROM market_credentials WHERE provider = ? AND EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})`
					)
					.bind(provider, session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS),
				this.db
					.prepare(MARKET_VAULT_FRESH_SESSION_SQL)
					.bind(session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS)
			]);
		} catch {
			throw new MarketVaultError('vault_unavailable');
		}
		const [deletion, activeSession] = result;
		if (!deletion.meta.changes && !activeSession.results.length) {
			throw new MarketVaultError('fresh_passkey_required');
		}
	}
}
