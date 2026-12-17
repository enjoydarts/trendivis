import { error, json } from '@sveltejs/kit';
import {
	chartHistoryUnavailable,
	marketIndexChartRequest,
	marketIndexChartSeries
} from '$lib/server/market-index-chart.ts';
import { MarketIndexPreparedStore } from '$lib/server/market-index-prepared.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { provider, code, date, db, bucket } = marketIndexChartRequest(event);
	const history = await new MarketIndexPreparedStore(db, bucket)
		.readSeries(provider, code, date || undefined)
		.catch((cause) => chartHistoryUnavailable(cause, 'history'));
	if (!history) error(404, 'Index history not found');
	return json(marketIndexChartSeries(history), {
		headers: { 'cache-control': 'private, no-store' }
	});
};
