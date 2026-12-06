import { error } from '@sveltejs/kit';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);

	try {
		const [instruments, imports, connections] = await Promise.all([
			store.listInstruments(),
			store.listLatestImports(),
			key
				? new MarketVault(env.DB, key).status()
				: { jquants: { configured: false }, eodhd: { configured: false } }
		]);
		return { instruments, imports, connections };
	} catch {
		error(503, 'Market data storage is unavailable');
	}
};
