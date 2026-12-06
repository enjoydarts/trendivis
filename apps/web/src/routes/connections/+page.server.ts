import { error } from '@sveltejs/kit';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import type { PageServerLoad } from './$types';

const emptyConnections = { jquants: { configured: false }, eodhd: { configured: false } };

export const load: PageServerLoad = async ({ locals, platform }) => {
	const session = locals.passkeySession;
	const env = platform?.env;
	if (!locals.authOrigin || !session || !env?.DB) {
		return { vaultReady: false, fresh: false, connections: emptyConnections };
	}

	const fresh = session.issuedAt >= Date.now() - PASSKEY_FRESH_MAX_AGE * 1000;
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	if (!key) return { vaultReady: false, fresh, connections: emptyConnections };

	try {
		return { vaultReady: true, fresh, connections: await new MarketVault(env.DB, key).status() };
	} catch {
		error(503, 'Market data settings storage is unavailable');
	}
};
