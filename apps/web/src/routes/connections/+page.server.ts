import { error } from '@sveltejs/kit';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import { logoDevCredentialStatus } from '$lib/server/logo-dev-settings.ts';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import type { PageServerLoad } from './$types';

const emptyConnections = { jquants: { configured: false }, eodhd: { configured: false } };
const emptyLogoDev = { configured: false, source: 'none' as const };

export const load: PageServerLoad = async ({ locals, platform }) => {
	const session = locals.passkeySession;
	const env = platform?.env;
	if (!locals.authOrigin || !session || !env?.DB) {
		return {
			vaultReady: false,
			fresh: false,
			connections: emptyConnections,
			logoDev: emptyLogoDev
		};
	}

	const fresh = session.issuedAt >= Date.now() - PASSKEY_FRESH_MAX_AGE * 1000;
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	let logoDev;
	try {
		logoDev = await logoDevCredentialStatus(env.DB, env.LOGO_DEV_PUBLISHABLE_KEY);
	} catch {
		error(503, 'Logo.dev settings storage is unavailable');
	}
	if (!key) return { vaultReady: false, fresh, connections: emptyConnections, logoDev };

	try {
		return {
			vaultReady: true,
			fresh,
			connections: await new MarketVault(env.DB, key).status(),
			logoDev
		};
	} catch {
		error(503, 'Market data settings storage is unavailable');
	}
};
