import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePriceRates } from './settings.ts';

test('accepts fixed precision USD token rates and rejects malformed values', () => {
	assert.deepEqual(parsePriceRates({ input: '0.25', output: '1.50', cacheRead: '0.025' }), {
		input: '0.25',
		output: '1.50',
		cacheRead: '0.025'
	});
	assert.deepEqual(parsePriceRates({ input: '0', output: '0', cacheWrite5m: '0' }), {
		input: '0',
		output: '0',
		cacheWrite5m: '0'
	});
	assert.equal(parsePriceRates({ input: '-0.01', output: '1' }), null);
	assert.equal(parsePriceRates({ input: '0.1234567890123', output: '1' }), null);
	assert.equal(parsePriceRates({ input: '1', output: '1', unexpected: '3' }), null);
	assert.equal(parsePriceRates(null), null);
});
