import { jquantsPacingLimit, MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { postMarketConnection } from '$lib/server/market-connection.ts';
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
	const budget = env?.DB
		? new MarketBudget(env.DB, marketBudgetLimits(env), {
				jquantsRequestsPerMinute: jquantsPacingLimit(
					env.MARKET_BACKFILL_MODE,
					env.MARKET_TOPIX_MODE
				)
			})
		: null;
	return postMarketConnection(request, { authOrigin, passkeySession, vault, budget });
};
