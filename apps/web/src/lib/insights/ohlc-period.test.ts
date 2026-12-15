import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateStoredOhlc } from './ohlc-period.ts';

const points = [
	{ session: '2026-12-07', open: 10, high: 12, low: 9, close: 11, volume: 20 },
	{ session: '2026-12-08', open: 11, high: 14, low: 10, close: 13, volume: 0 }
];
const sessions = points.map(({ session }) => session);

test('aggregates only stored values and emits valid monthly chart dates', () => {
	assert.deepEqual(aggregateStoredOhlc(points, 'month', sessions), {
		candles: [{ time: '2026-12-01', open: 10, high: 14, low: 9, close: 13 }],
		volumes: [{ time: '2026-12-01', volume: 20, positive: true }]
	});
});

test('does not fill missing days or require OHLC for observed volume', () => {
	assert.deepEqual(aggregateStoredOhlc(points, 'week', [...sessions, '2026-12-09']), {
		candles: [],
		volumes: []
	});
	const noOhlc = points.map((point) => ({ ...point, open: null, high: null, low: null }));
	assert.deepEqual(aggregateStoredOhlc(noOhlc, 'week', sessions), {
		candles: [],
		volumes: [{ time: '2026-12-07', volume: 20, positive: null }]
	});
	assert.equal(aggregateStoredOhlc(noOhlc, 'day').volumes[1]?.volume, 0);
});
