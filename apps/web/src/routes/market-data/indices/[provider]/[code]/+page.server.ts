import { error } from '@sveltejs/kit';
import {
	chartHistoryUnavailable,
	marketIndexChartRequest,
	marketIndexChartSeries
} from '$lib/server/market-index-chart.ts';
import { marketIndexLabel } from '$lib/server/market-index-labels.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { provider, code, date, store } = marketIndexChartRequest(event);
	const through = date || undefined;
	const preview = await store
		.readSeriesPreview(provider, code, through)
		.catch((cause) => chartHistoryUnavailable(cause, 'preview'));
	const history =
		preview ??
		(await store
			.readSeries(provider, code, through)
			.catch((cause) => chartHistoryUnavailable(cause, 'history')));
	if (!history) error(404, 'Index history not found');
	return {
		...marketIndexLabel(provider, code),
		provider,
		date,
		...marketIndexChartSeries(history),
		historyPending: preview !== null
	};
};
