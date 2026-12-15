import assert from 'node:assert/strict';
import test from 'node:test';
import { captureUsUniverseSymbol } from './us-universe-daily.ts';

const from = '2026-12-01';
const anchorSession = '2026-12-10';
const session = '2026-12-11';
const tradingDates = new Set([from, anchorSession, session]);
const bar = (date: string, close: number, adjustedClose: number | null = close) => ({
	session: date,
	close,
	volume: 100,
	adjustedClose
});

test('incrementally appends a quote with a flat adjustment basis in one request', async () => {
	const priceCalls: [string, string][] = [];
	const splitCalls: [string, string][] = [];
	const result = await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: {
			bars: [bar(anchorSession, 100, 50)],
			splits: [{ session: from, priceFactor: 0.5 }]
		},
		loadPrices: async (start, end) => {
			priceCalls.push([start, end]);
			return [bar(anchorSession, 100, 50), bar(session, 102, 51)];
		},
		loadSplits: async (start, end) => {
			splitCalls.push([start, end]);
			return [];
		}
	});

	assert.deepEqual(priceCalls, [[anchorSession, session]]);
	assert.deepEqual(splitCalls, []);
	assert.deepEqual(
		result.bars.map(({ session: date }) => date),
		[anchorSession, session]
	);
	assert.deepEqual(result.splits, [{ session: from, priceFactor: 0.5 }]);
});

test('preserves provider OHLCV fields on incremental raw bars without extra requests', async () => {
	const priceCalls: [string, string][] = [];
	const result = await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: { bars: [{ ...bar(anchorSession, 100), open: 99, high: 101, low: 98 }], splits: [] },
		loadPrices: async (start, end) => {
			priceCalls.push([start, end]);
			return [
				{ ...bar(anchorSession, 100), open: 99, high: 101, low: 98 },
				{ ...bar(session, 102), open: 100, high: 103, low: 99 }
			];
		},
		loadSplits: async () => []
	});
	assert.deepEqual(priceCalls, [[anchorSession, session]]);
	assert.deepEqual(result.bars.at(-1), {
		session,
		close: 102,
		volume: 100,
		adjustedClose: 102,
		open: 100,
		high: 103,
		low: 99
	});
});

test('rechecks split history when the raw-to-adjusted basis changes', async () => {
	const splitCalls: [string, string][] = [];
	const result = await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: { bars: [bar(anchorSession, 100, 100)], splits: [] },
		loadPrices: async () => [bar(anchorSession, 100, 50), bar(session, 50, 50)],
		loadSplits: async (start, end) => {
			splitCalls.push([start, end]);
			return [{ session, priceFactor: 0.5 }];
		}
	});

	assert.deepEqual(splitCalls, [[anchorSession, session]]);
	assert.deepEqual(result.splits, [{ session, priceFactor: 0.5 }]);
});

test('verifies splits when adjustment data is missing', async () => {
	let splitRequests = 0;
	await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: { bars: [bar(anchorSession, 100, null)], splits: [] },
		loadPrices: async () => [bar(anchorSession, 100, null), bar(session, 101, null)],
		loadSplits: async () => {
			splitRequests++;
			return [];
		}
	});
	assert.equal(splitRequests, 1);
});

test('first capture fetches prices and split history over the full requested range', async () => {
	const priceCalls: [string, string][] = [];
	const splitCalls: [string, string][] = [];
	const result = await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: null,
		loadPrices: async (start, end) => {
			priceCalls.push([start, end]);
			return [bar(from, 90), bar(anchorSession, 100), bar(session, 102)];
		},
		loadSplits: async (start, end) => {
			splitCalls.push([start, end]);
			return [{ session: anchorSession, priceFactor: 0.5 }];
		}
	});

	assert.deepEqual(priceCalls, [[from, session]]);
	assert.deepEqual(splitCalls, [[from, session]]);
	assert.deepEqual(
		result.bars.map(({ session: date }) => date),
		[from, anchorSession, session]
	);
	assert.deepEqual(result.splits, [{ session: anchorSession, priceFactor: 0.5 }]);
});

test('a cached symbol with no new quote does not fetch split history', async () => {
	let splitRequests = 0;
	const result = await captureUsUniverseSymbol({
		from,
		session,
		tradingDates,
		previous: { bars: [bar(anchorSession, 100)], splits: [] },
		loadPrices: async () => [bar(anchorSession, 100)],
		loadSplits: async () => {
			splitRequests++;
			return [];
		}
	});
	assert.equal(splitRequests, 0);
	assert.deepEqual(result.bars, [bar(anchorSession, 100)]);
});
