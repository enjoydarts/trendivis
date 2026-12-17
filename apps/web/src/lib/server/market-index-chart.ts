import { error, type RequestEvent } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import type { PriceChartPoint } from '$lib/components/price-chart.ts';
import type { MarketImportStore } from './market-import-store.ts';
import {
	MarketIndexStore,
	type MarketIndexProvider,
	type MarketIndexSeries
} from './market-index-store.ts';
import { requireMarketData } from './private-market-data.ts';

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

export function marketIndexChartSeries(history: {
	bars: readonly Pick<
		MarketIndexSeries['bars'][number],
		'session' | 'open' | 'high' | 'low' | 'close'
	>[];
	lastObservedAt: string;
}) {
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
		daily,
		weekly: periods(daily, monday),
		monthly: periods(daily, (session) => session.slice(0, 7)),
		lastObservedAt: history.lastObservedAt
	};
}

export function marketIndexChartRequest(event: RequestEvent): {
	provider: MarketIndexProvider;
	code: string;
	date: string;
	store: MarketIndexStore;
	nativeStore: MarketImportStore;
	db: D1Database;
	bucket: R2Bucket;
} {
	const { env, store: nativeStore } = requireMarketData(event);
	const { provider, code } = event.params;
	if (provider !== 'eodhd' && provider !== 'jquants') error(404, 'Index not found');
	if (!code || !/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(code)) error(404, 'Index not found');
	const date = event.url.searchParams.get('date') ?? '';
	if (date && !isProviderSession(date)) error(400, 'Invalid index date');

	return {
		provider,
		code,
		date,
		store: new MarketIndexStore(env.DB, env.HISTORY),
		nativeStore,
		db: env.DB,
		bucket: env.HISTORY
	};
}

export function chartHistoryUnavailable(cause: unknown, phase: 'preview' | 'history'): never {
	console.warn({
		event: 'market_index_chart_unavailable',
		phase,
		reason: cause instanceof Error ? cause.message : 'Unknown error'
	});
	error(503, 'Index history is unavailable');
}
