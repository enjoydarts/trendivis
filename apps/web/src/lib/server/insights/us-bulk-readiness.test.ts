import assert from 'node:assert/strict';
import test from 'node:test';
import { isUsBulkFeedReady } from './us-universe-runner.ts';
import type { UsUniverseListing } from './us-universe-store.ts';

const roster: UsUniverseListing[] = [
	...Array.from({ length: 100 }, (_, index) => ({
		symbol: `S${index}`,
		name: `Stock ${index}`,
		venue: 'NYSE' as const,
		identity: `stock-${index}`,
		securityId: `stock-${index}`
	})),
	...Array.from({ length: 200 }, (_, index) => ({
		symbol: `E${index}`,
		name: `ETF ${index}`,
		venue: 'NYSE' as const,
		asset: 'etf' as const,
		identity: `etf-${index}`,
		securityId: `etf-${index}`
	}))
];

function prices(stockCount: number, etfCount: number) {
	return new Map(
		roster
			.filter((listing) =>
				listing.asset === 'etf'
					? Number(listing.symbol.slice(1)) < etfCount
					: Number(listing.symbol.slice(1)) < stockCount
			)
			.map(({ symbol }) => [symbol, {}])
	);
}

test('accepts 99% continuing stock and ETF coverage at the first post-close run', () => {
	assert.equal(
		isUsBulkFeedReady({
			prices: prices(99, 198),
			roster,
			priorObserved: { stock: 100, etf: 200 },
			closesAt: '2026-12-14T21:00:00.000Z',
			now: Date.parse('2026-12-14T21:30:00.000Z')
		}),
		true
	);
});

test('retries a materially sparse feed early and releases it after the delivery window', () => {
	const input = {
		prices: prices(98, 200),
		roster,
		priorObserved: { stock: 100, etf: 200 },
		closesAt: '2026-12-14T21:00:00.000Z'
	};
	assert.equal(isUsBulkFeedReady({ ...input, now: Date.parse('2026-12-14T21:30:00.000Z') }), false);
	assert.equal(isUsBulkFeedReady({ ...input, now: Date.parse('2026-12-15T00:00:00.000Z') }), true);
});

test('does not block a fresh install without prior observed history', () => {
	assert.equal(
		isUsBulkFeedReady({
			prices: new Map([['S0', {}]]),
			roster,
			priorObserved: { stock: 0, etf: 0 },
			closesAt: '2026-12-14T21:00:00.000Z',
			now: Date.parse('2026-12-14T21:30:00.000Z')
		}),
		true
	);
});
