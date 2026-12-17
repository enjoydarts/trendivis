import { error, json } from '@sveltejs/kit';
import {
	chartHistoryUnavailable,
	marketIndexChartRequest,
	marketIndexChartSeries
} from '$lib/server/market-index-chart.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { provider, code, date, store } = marketIndexChartRequest(event);
	const history = await store
		.readSeries(provider, code, date || undefined)
		.catch((cause) => chartHistoryUnavailable(cause, 'history'));
	if (!history) error(404, 'Index history not found');
	return json(marketIndexChartSeries(history), {
		headers: { 'cache-control': 'private, no-store' }
	});
};
