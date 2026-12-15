import assert from 'node:assert/strict';
import test from 'node:test';
import { mergePriceChartSeries } from './chart-price-options.ts';

const sessions = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
const ohlc = sessions.map((session, index) => ({
	session,
	open: 10 + index,
	high: 12 + index,
	low: 9 + index,
	close: 11 + index,
	volume: 100 + index
}));

test('keeps daily price and indicator holes on the trading-session timeline', () => {
	const result = mergePriceChartSeries({
		prices: [
			{ session: sessions[0], close: 11 },
			{ session: sessions[2], close: 13 }
		],
		timeline: sessions.slice(0, 3),
		technical: ohlc,
		period: 'day',
		indicator: [
			{ session: sessions[0], value: 35 },
			{ session: sessions[2], value: 55 }
		]
	});

	assert.deepEqual(result.points, [
		{ session: sessions[0], close: 11 },
		{ session: sessions[1], close: null },
		{ session: sessions[2], close: 13 }
	]);
	assert.deepEqual(result.sessions, sessions.slice(0, 3));
	assert.deepEqual(
		result.candles.map(({ time }) => time),
		result.sessions
	);
	assert.deepEqual(
		result.volumes.map(({ time }) => time),
		result.sessions
	);
	assert.deepEqual(result.indicator, [
		{ session: sessions[0], value: 35 },
		{ session: sessions[1], value: null },
		{ session: sessions[2], value: 55 }
	]);
});

test('uses the bucket end for grouped close and indicator, with bucket-start labels', () => {
	const result = mergePriceChartSeries({
		prices: sessions.map((session, index) => ({ session, close: 20 + index })),
		timeline: sessions,
		technical: ohlc,
		period: 'week',
		indicator: sessions.map((session, index) => ({ session, value: 30 + index }))
	});

	assert.deepEqual(result.points, [{ session: '2026-12-07', close: 24 }]);
	assert.deepEqual(result.indicator, [{ session: '2026-12-07', value: 34 }]);
});

test('omits weekly candle and volume if one expected trading day is missing', () => {
	const result = mergePriceChartSeries({
		prices: sessions.map((session, index) => ({ session, close: 20 + index })),
		timeline: sessions,
		technical: ohlc.filter(({ session }) => session !== sessions[2]),
		period: 'week',
		indicator: []
	});

	assert.deepEqual(result.candles, []);
	assert.deepEqual(result.volumes, []);
});

test('aggregates a complete week of OHLC and volume', () => {
	const result = mergePriceChartSeries({
		prices: sessions.map((session, index) => ({ session, close: 20 + index })),
		timeline: sessions,
		technical: ohlc,
		period: 'week',
		indicator: []
	});

	assert.deepEqual(result.candles, [{ time: '2026-12-07', open: 10, high: 16, low: 9, close: 15 }]);
	assert.deepEqual(result.volumes, [{ time: '2026-12-07', volume: 510, positive: true }]);
});
