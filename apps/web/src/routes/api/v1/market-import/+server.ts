import { MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { postMarketImport } from '$lib/server/market-import.ts';
import { MarketImportStore } from '$lib/server/market-import-store.ts';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, platform }) => {
	const { authOrigin, passkeySession } = locals;
	const env = platform?.env;
	const key =
		authOrigin && passkeySession && env?.DB
			? await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY)
			: null;
	const vault = key && env?.DB ? new MarketVault(env.DB, key) : null;
	const store = env?.DB && env.HISTORY ? new MarketImportStore(env.DB, env.HISTORY) : null;
	const budget = env?.DB ? new MarketBudget(env.DB, marketBudgetLimits(env)) : null;
	return postMarketImport(request, { authOrigin, passkeySession, vault, store, budget });
};
