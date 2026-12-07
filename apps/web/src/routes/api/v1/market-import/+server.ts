import { jquantsPacingLimit, MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { MarketCaptureWitnesses } from '$lib/server/market-capture-witnesses.ts';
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
	const db = env?.DB;
	const imports = db && env.HISTORY ? new MarketImportStore(db, env.HISTORY) : null;
	const store =
		db && imports
			? {
					async save(input: Parameters<MarketImportStore['save']>[0]) {
						const saved = await imports.save(input);
						if (saved.instrument.provider === 'jquants' && saved.instrument.market === 'JP') {
							try {
								const witnesses = new MarketCaptureWitnesses(db);
								await witnesses.attestImport(saved.id);
								await witnesses.reconcileImports();
							} catch {
								console.warn('Market import availability could not be recorded');
							}
						}
						return saved;
					}
				}
			: null;
	const budget = env?.DB
		? new MarketBudget(env.DB, marketBudgetLimits(env), {
				jquantsRequestsPerMinute: jquantsPacingLimit(
					env.MARKET_BACKFILL_MODE,
					env.MARKET_TOPIX_MODE
				)
			})
		: null;
	return postMarketImport(request, { authOrigin, passkeySession, vault, store, budget });
};
