import { error } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import { MarketCsvImportStore } from '$lib/server/market-csv-import-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const { id } = event.params;
	if (!/^csv:[a-f0-9]{64}:[A-Z0-9][A-Z0-9._-]{0,23}$/.test(id)) error(404, 'CSV series not found');

	const from = event.url.searchParams.get('from');
	const to = event.url.searchParams.get('to');
	if (
		event.url.searchParams.getAll('from').length > 1 ||
		event.url.searchParams.getAll('to').length > 1 ||
		((from !== null || to !== null) &&
			(!isProviderSession(from) ||
				!isProviderSession(to) ||
				from > to ||
				Date.parse(to) - Date.parse(from) > 365 * 86_400_000))
	)
		error(400, 'Use a date range of up to 366 days');

	const history = await new MarketCsvImportStore(env.DB, env.HISTORY)
		.history(id, from && to ? { from, to } : undefined)
		.catch(() => error(503, 'CSV history is unavailable'));
	if (!history) error(404, 'CSV series not found');
	return { history, range: { from: from ?? '', to: to ?? '' } };
};
