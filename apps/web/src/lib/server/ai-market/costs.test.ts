import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetUsdToPico, usdToPico } from './costs.ts';

test('USD budget parsing accepts valid HTML number decimal forms exactly', () => {
	assert.equal(budgetUsdToPico('.5'), 500_000_000_000);
	assert.equal(budgetUsdToPico('1e-6'), 1_000_000);
	assert.equal(budgetUsdToPico('1E+2'), 100_000_000_000_000);
	assert.equal(budgetUsdToPico('0.000000000001'), 1);
});

test('USD budget parsing rejects unsupported precision and unsafe values', () => {
	assert.equal(budgetUsdToPico('1e-13'), null);
	assert.equal(budgetUsdToPico('1e100'), null);
	assert.equal(budgetUsdToPico('-1'), null);
	assert.equal(budgetUsdToPico('not a number'), null);
	assert.equal(usdToPico('1e-6'), null, 'provider pricing parser contract remains strict');
});
