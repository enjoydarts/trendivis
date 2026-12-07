import { error, fail } from '@sveltejs/kit';
import { MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { MarketCaptureWitnesses } from '$lib/server/market-capture-witnesses.ts';
import { MarketCsvImportStore } from '$lib/server/market-csv-import-store.ts';
import { MarketJQuantsPageStore } from '$lib/server/market-jquants-page-store.ts';
import { loadMarketVaultKey, MarketVault } from '$lib/server/market-vault.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

const pageSize = 50;
const searchMaxLength = 100;

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const query = (event.url.searchParams.get('q') ?? '').trim().slice(0, searchMaxLength);
	const rawPage = event.url.searchParams.get('page') ?? '';
	const requestedPage = /^[1-9]\d*$/.test(rawPage) ? Number(rawPage) : 1;
	const page = requestedPage <= Math.floor(Number.MAX_SAFE_INTEGER / pageSize) ? requestedPage : 1;
	if (event.url.searchParams.get('source') === 'csv') {
		try {
			const { instruments, total } = await new MarketCsvImportStore(
				env.DB,
				env.HISTORY
			).listInstruments({ limit: pageSize, offset: (page - 1) * pageSize, search: query });
			return {
				source: 'csv' as const,
				instruments,
				nativeEnabled: env.FIXTURE_MODE === 'enabled',
				catalog: { query, page, hasNext: total > page * pageSize, needsRepair: false },
				searchMaxLength
			};
		} catch {
			error(503, 'Market data storage is unavailable');
		}
	}
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env));
	const pages = new MarketJQuantsPageStore(env.DB, env.HISTORY);

	try {
		const now = new Date();
		const [instruments, imports, connections, jquants, eodhd, needsRepair] = await Promise.all([
			store.listInstruments({ limit: pageSize + 1, offset: (page - 1) * pageSize, query }),
			store.listLatestImports(),
			key
				? new MarketVault(env.DB, key).status()
				: { jquants: { configured: false }, eodhd: { configured: false } },
			budget.status('jquants', now),
			budget.status('eodhd', now),
			pages.hasUnindexedCommittedPages()
		]);
		const visibleInstruments = instruments.slice(0, pageSize);
		const visibleIds = new Set(visibleInstruments.map(({ id }) => id));
		return {
			source: 'native' as const,
			nativeEnabled: true,
			instruments: visibleInstruments,
			imports: imports.filter(({ instrument }) => visibleIds.has(instrument.id)),
			connections,
			budgets: { jquants, eodhd },
			catalog: { query, page, hasNext: instruments.length > pageSize, needsRepair },
			searchMaxLength
		};
	} catch {
		error(503, 'Market data storage is unavailable');
	}
};

export const actions = {
	repair: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
			error(403, 'Request origin does not match');
		}
		try {
			const repair = await new MarketJQuantsPageStore(env.DB, env.HISTORY).reindexCommittedPages();
			const witnesses = new MarketCaptureWitnesses(env.DB);
			const progress = await Promise.allSettled([
				witnesses.reconcileScans(),
				witnesses.reconcileImports()
			]);
			if (progress.some(({ status }) => status === 'rejected')) {
				console.warn('Market capture witness reconciliation failed');
			}
			return { repair };
		} catch {
			return fail(503, { repairUnavailable: true } as const);
		}
	}
} satisfies Actions;
