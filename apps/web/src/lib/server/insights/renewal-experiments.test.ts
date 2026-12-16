import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelReturn, scoreExperiment, validateForecast } from './renewal-experiments.ts';

test('forecast schema enforces evidence and calibrated direction', () => {
	const allowed = new Set(['close_vs_sma20']);
	assert.equal(
		validateForecast(
			{
				horizon: 5,
				direction: 'flat',
				probabilities: { up: 0.25, flat: 0.55, down: 0.2 },
				evidenceIds: ['close_vs_sma20']
			},
			allowed
		).direction,
		'flat'
	);
	assert.throws(() =>
		validateForecast(
			{
				horizon: 5,
				direction: 'up',
				probabilities: { up: 0.25, flat: 0.55, down: 0.2 },
				evidenceIds: ['close_vs_sma20']
			},
			allowed
		)
	);
	assert.throws(() =>
		validateForecast(
			{ horizon: 5, direction: 'up', probabilities: null, evidenceIds: ['invented'] },
			allowed
		)
	);
});
test('labels include threshold boundaries and score brier with common eligible trials', () => {
	assert.equal(labelReturn(5, 0.01), 'flat');
	assert.equal(labelReturn(5, 0.0101), 'up');
	const base = {
		market: 'JP',
		instrumentId: 'A',
		session: '2026-01-01',
		horizon: 5 as const,
		inputHash: 'x',
		promptVersion: 'v1',
		cutoff: '2026-01-02',
		actualReturn: 0,
		actualAt: '2026-01-10',
		cost: 1,
		costKnown: true,
		failed: false,
		forecastAt: '2026-01-01'
	};
	const trials = ['a', 'b'].map((modelId) => ({
		...base,
		id: modelId,
		sampleId: 'case-1',
		modelId,
		direction: 'flat' as const,
		probabilities: { up: 0.25, flat: 0.55, down: 0.2 }
	}));
	const score = scoreExperiment(trials, 5);
	assert.ok(Math.abs(score.brier! - 0.305) < 1e-12);
	assert.equal(score.commonCount, 1);
	assert.equal(score.rankStatus, 'collecting');
});
