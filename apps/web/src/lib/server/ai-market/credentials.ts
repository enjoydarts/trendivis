import {
	loadMarketVaultKey,
	MARKET_VAULT_FRESH_DURATION_MS,
	MARKET_VAULT_FRESH_SESSION_SQL,
	MarketVaultError
} from '../market-vault.ts';
import type { PasskeySession } from '../passkeys.ts';

export type OpenRouterKeyBindings = {
	MARKET_DATA_VAULT_KEY?: string;
	TRENDIVIS_OPENROUTER_KEY?: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const aad = encoder.encode('trendivis.openrouter_credentials.v1');
export const isOpenRouterApiKey = (value: string) => /^[\x21-\x7e]{16,512}$/.test(value);

export async function resolveOpenRouterApiKey(db: D1Database, env: OpenRouterKeyBindings) {
	try {
		const stored = await db
			.prepare('SELECT nonce, ciphertext FROM openrouter_credentials WHERE id=1')
			.first<{ nonce: number[]; ciphertext: number[] }>();
		if (!stored) return env.TRENDIVIS_OPENROUTER_KEY?.trim() || null;
		const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
		if (!key) return null;
		const decrypted = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: Uint8Array.from(stored.nonce), additionalData: aad },
			key,
			Uint8Array.from(stored.ciphertext)
		);
		const apiKey = decoder.decode(decrypted);
		return isOpenRouterApiKey(apiKey) ? apiKey : null;
	} catch {
		return null;
	}
}

export async function saveOpenRouterApiKey(
	db: D1Database,
	key: CryptoKey,
	apiKey: string,
	session: PasskeySession,
	activate = false
) {
	let saved: D1Result | undefined;
	try {
		const nonce = crypto.getRandomValues(new Uint8Array(12));
		const ciphertext = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: nonce, additionalData: aad },
			key,
			encoder.encode(apiKey)
		);
		const credentialWrite = db
			.prepare(
				`INSERT INTO openrouter_credentials (id,format_version,nonce,ciphertext)
				 SELECT 1,1,?,? WHERE EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
				 ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,ciphertext=excluded.ciphertext`
			)
			.bind(nonce.buffer, ciphertext, session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS);
		if (activate) {
			[saved] = await db.batch([
				credentialWrite,
				db.prepare(
					`INSERT INTO ai_connections (provider,enabled)
					 SELECT 'openrouter',1 WHERE changes()>0
					 ON CONFLICT(provider) DO UPDATE SET enabled=excluded.enabled`
				)
			]);
		} else {
			saved = await credentialWrite.run();
		}
	} catch {
		throw new MarketVaultError('vault_unavailable');
	}
	if (!saved?.meta.changes) throw new MarketVaultError('fresh_passkey_required');
}
