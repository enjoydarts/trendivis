import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateUs52WeekHigh } from './us-52-week.ts';

const session = '2025-12-31';
const dates = ['2024-12-31', '2025-01-02', '2025-12-31'];
const bars = dates.map((session, index) => ({ session, close: [100, 50, 60][index]! }));

test('calculates the highest close on the current split-adjusted basis', () => {
	assert.equal(
		calculateUs52WeekHigh({
			session,
			coveredFrom: '2024-12-01',
			tradingSessions: dates,
			bars,
			splits: [{ session: '2025-06-01', priceFactor: 2 }]
		}),
		100
	);
});

test('returns null when expected trading prices are missing or history coverage is short', () => {
	assert.equal(
		calculateUs52WeekHigh({
			session,
			coveredFrom: '2024-12-01',
			tradingSessions: dates,
			bars: [bars[2]!],
			splits: []
		}),
		null
	);
	assert.equal(
		calculateUs52WeekHigh({
			session,
			coveredFrom: '2025-01-03',
			tradingSessions: dates,
			bars,
			splits: []
		}),
		null
	);
});
