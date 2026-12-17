import { error } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import { MarketIndexStore } from '$lib/server/market-index-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

const searchLimit = 80;
const pageSize = 60;
const indexName: Record<string, string> = {
	GSPC: 'S&P 500',
	SOX: 'PHLX Semiconductor',
	VIX: 'Cboe Volatility Index',
	DJI: 'Dow Jones Industrial Average',
	IXIC: 'NASDAQ Composite',
	NDX: 'NASDAQ 100',
	N225: '日経平均株価 (Nikkei 225)',
	GDAXI: 'DAX',
	HSI: 'Hang Seng',
	'0000': 'TOPIX',
	'0028': 'TOPIX Core30'
};

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const query = (event.url.searchParams.get('q') ?? '').trim().slice(0, searchLimit);
	const dateInput = event.url.searchParams.get('date') ?? '';
	const date = isProviderSession(dateInput) ? dateInput : '';
	const requestedPage = Number(event.url.searchParams.get('page') ?? 1);
	const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
	try {
		const store = new MarketIndexStore(env.DB, env.HISTORY);
		const sources = await Promise.all([
			date ? store.read('jquants', date) : store.readLatest('jquants'),
			date ? store.read('eodhd', date) : store.readLatest('eodhd')
		]);
		const normalizedQuery = query.toLowerCase();
		const filtered = sources.flatMap((source, index) => {
			if (!source) return [];
			const provider = index === 0 ? 'jquants' : 'eodhd';
			return source.rows
				.map((row) => {
					const code = row.code.replace(/\.INDX$/i, '');
					return {
						...row,
						provider,
						date: source.date,
						name: indexName[code] ?? code,
						symbol: provider === 'eodhd' ? `${code}.INDX` : code
					};
				})
				.filter(
					({ symbol, name }) =>
						symbol.toLowerCase().includes(normalizedQuery) ||
						name.toLowerCase().includes(normalizedQuery)
				);
		});
		filtered.sort((a, b) => a.code.localeCompare(b.code) || a.provider.localeCompare(b.provider));
		const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
		const currentPage = Math.min(page, pages);
		const items = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
		return {
			query,
			date,
			items,
			total: filtered.length,
			page: currentPage,
			pages,
			hasData: sources.some(Boolean),
			searchLimit
		};
	} catch {
		error(503, 'Index data is unavailable');
	}
};
