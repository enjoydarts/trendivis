import { error } from '@sveltejs/kit';
import type { ChartPoint } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '$lib/server/market-analysis-input.ts';
import type { ImportedMarketHistory } from '$lib/server/market-import-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { store } = requireMarketData(event);
	const { id } = event.params;
	if (id.length > 80 || !/^(jquants|eodhd):/.test(id)) error(404, 'Instrument not found');

	const from = event.url.searchParams.get('from');
	const to = event.url.searchParams.get('to');
	let range: { from: string; to: string } | undefined;
	if (from !== null || to !== null) {
		if (
			!isProviderSession(from) ||
			!isProviderSession(to) ||
			from > to ||
			Date.parse(to) - Date.parse(from) > 30 * 86_400_000
		) {
			error(400, 'Use a date range of up to 31 days');
		}
		range = { from, to };
	}

	let history: ImportedMarketHistory | null;
	try {
		history = await store.history(id, undefined, range);
	} catch {
		error(503, 'Market data storage is unavailable');
	}
	const first = history?.bars[0];
	const last = history?.bars.at(-1);
	if (!history || !first || !last) error(404, 'Instrument not found');

	let preparation;
	try {
		({ preparation } = await prepareMarketAnalysisInput(
			store,
			history.instrument,
			last.session,
			new Date().toISOString()
		));
	} catch {
		error(503, 'Market data storage is unavailable');
	}

	const daily: ChartPoint[] = history.bars.map(({ session, open, high, low, close, volume }) => ({
		session,
		open,
		high,
		low,
		close,
		volume,
		sma20: null,
		sma50: null,
		sma200: null,
		rsi14: null,
		macd: null,
		macdSignal: null,
		macdHistogram: null
	}));
	return {
		instrument: history.instrument,
		daily,
		sessions: history.totalSessions,
		firstSession: first.session,
		lastSession: last.session,
		lastObservedAt: history.lastObservedAt,
		limited: history.limited,
		preparation
	};
};
