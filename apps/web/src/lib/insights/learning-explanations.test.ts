import assert from 'node:assert/strict';
import test from 'node:test';
import { explainIndicator, explainMarketBreadth } from './learning-explanations.ts';

test('uses observed RSI bands and leaves missing states undefined', () => {
	assert.match(explainIndicator('rsi14', { session: '2026-12-11', value: 70 }).state ?? '', /上げ/);
	assert.match(explainIndicator('rsi14', { session: '2026-12-11', value: 30 }).state ?? '', /下げ/);
	assert.equal(explainIndicator('rsi14').state, null);
});

test('describes breadth using only comparable observations', () => {
	assert.match(
		explainMarketBreadth({ comparable: 9, rising: 5, falling: 4, flat: 0 })?.state ?? '',
		/過半数が上昇/
	);
	assert.equal(explainMarketBreadth({ comparable: 0, rising: 0, falling: 0, flat: 0 }), null);
});
