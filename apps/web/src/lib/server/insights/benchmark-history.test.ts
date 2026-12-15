import assert from 'node:assert/strict';
import test from 'node:test';
import { compareBenchmarkReturns } from './benchmark-history.ts';

test('starts on the first mutually observed close and ignores unavailable dates', () => {
	const dates = ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'] as const;
	const stock = dates.map((session, index) => ({ session, close: [170, 200, 210, 220][index]! }));
	const benchmark = dates.map((session, index) => ({
		session,
		close: [null, 1000, null, 1050][index]!
	}));
	const result = compareBenchmarkReturns(stock, benchmark);
	assert.equal(result?.from, dates[1]);
	assert.equal(result?.to, dates[3]);
	assert.ok(Math.abs(result!.difference - 0.05) < 1e-10);
	assert.equal(compareBenchmarkReturns(stock, benchmark.slice(0, 2)), null);
});
