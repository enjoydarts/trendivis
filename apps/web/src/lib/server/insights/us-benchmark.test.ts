import assert from 'node:assert/strict';
import test from 'node:test';
import { usBenchmarkFromCloses } from './us-benchmark.ts';

test('US benchmark uses exact prior exchange session closes and names missing data', () => {
	const measured = usBenchmarkFromCloses('2026-12-11', 600, 500);
	assert.equal(measured.name, 'S&P 500');
	assert.ok(Math.abs(measured.change! - 0.2) < 1e-12);
	assert.deepEqual(usBenchmarkFromCloses('2026-12-11', null, 500), {
		name: 'S&P 500',
		change: null
	});
	assert.deepEqual(usBenchmarkFromCloses('2026-12-12', 600, 500), {
		name: 'S&P 500',
		change: null
	});
});
