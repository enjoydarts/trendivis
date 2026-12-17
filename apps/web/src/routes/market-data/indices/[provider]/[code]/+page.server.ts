import { error } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import type { PriceChartPoint } from '$lib/components/price-chart.ts';
import { marketIndexLabel } from '$lib/server/market-index-labels.ts';
import { MarketIndexStore } from '$lib/server/market-index-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

const day = 86_400_000;

function monday(session: string) {
	const time = new Date(session + 'T00:00:00Z');
	return time.getTime() - ((time.getUTCDay() + 6) % 7) * day;
}

function periods(daily: PriceChartPoint[], keyFor: (session: string) => string | number) {
	const result: PriceChartPoint[] = [];
	let lastKey: string | number | undefined;
	for (const point of daily) {
		const key = keyFor(point.session);
		const current = result.at(-1);
		if (!current || key !== lastKey) {
			result.push({ ...point });
			lastKey = key;
			continue;
		}
		current.high =
			current.high === null || point.high === null ? null : Math.max(current.high, point.high);
		current.low =
			current.low === null || point.low === null ? null : Math.min(current.low, point.low);
		current.close = point.close;
		current.session = point.session;
	}
	return result;
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const { provider, code } = event.params;
	if (provider !== 'eodhd' && provider !== 'jquants') error(404, 'Index not found');
	if (!/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(code)) error(404, 'Index not found');
	const date = event.url.searchParams.get('date') ?? '';
	if (date && !isProviderSession(date)) error(400, 'Invalid index date');

	const store = new MarketIndexStore(env.DB, env.HISTORY);
	const history = await store.readSeries(provider, code, date || undefined).catch(() => {
		error(503, 'Index history is unavailable');
	});
	if (!history?.bars.length) error(404, 'Index history not found');
	const daily: PriceChartPoint[] = history.bars.map(({ session, open, high, low, close }) => ({
		session,
		open,
		high,
		low,
		close,
		volume: null,
		sma20: null,
		sma50: null,
		sma200: null,
		rsi14: null,
		macd: null,
		macdSignal: null,
		macdHistogram: null
	}));
	return {
		...marketIndexLabel(provider, code),
		provider,
		date,
		daily,
		weekly: periods(daily, monday),
		monthly: periods(daily, (session) => session.slice(0, 7)),
		lastObservedAt: history.lastObservedAt
	};
};
