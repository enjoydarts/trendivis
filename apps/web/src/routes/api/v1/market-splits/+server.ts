import { MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { MarketImportStore } from '$lib/server/market-import-store.ts';
import { MarketSplitStore } from '$lib/server/market-split-store.ts';
import { postMarketSplitSync } from '$lib/server/market-split-sync.ts';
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
	const instruments = env?.DB && env.HISTORY ? new MarketImportStore(env.DB, env.HISTORY) : null;
	const store = env?.DB ? new MarketSplitStore(env.DB) : null;
	const budget = env?.DB ? new MarketBudget(env.DB, marketBudgetLimits(env)) : null;
	return postMarketSplitSync(request, {
		authOrigin,
		passkeySession,
		vault,
		instruments,
		store,
		budget
	});
};
