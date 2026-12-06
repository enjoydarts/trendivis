import { error } from '@sveltejs/kit';
import { MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env));

	try {
		const now = new Date();
		const [instruments, imports, connections, jquants, eodhd] = await Promise.all([
			store.listInstruments(),
			store.listLatestImports(),
			key
				? new MarketVault(env.DB, key).status()
				: { jquants: { configured: false }, eodhd: { configured: false } },
			budget.status('jquants', now),
			budget.status('eodhd', now)
		]);
		return { instruments, imports, connections, budgets: { jquants, eodhd } };
	} catch {
		error(503, 'Market data storage is unavailable');
	}
};
