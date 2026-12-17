import { error, redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import {
	chartHistoryUnavailable,
	marketIndexChartRequest,
	marketIndexChartSeries
} from '$lib/server/market-index-chart.ts';
import { marketIndexLabel } from '$lib/server/market-index-labels.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { provider, code, date, store, nativeStore } = marketIndexChartRequest(event);
	if (provider === 'eodhd' && code.replace(/\.INDX$/, '') === 'SOX') {
		const id = 'eodhd:INDX:SOX';
		const instrument = await nativeStore.getInstrument(id).catch(() => null);
		if (instrument?.asset === 'index') {
			const path = resolve('/market-data/[id]', { id });
			redirect(307, date ? `${path}?${new URLSearchParams({ date })}` : path);
		}
	}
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
