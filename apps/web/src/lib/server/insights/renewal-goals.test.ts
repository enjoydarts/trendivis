import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoMarkets } from './demo.ts';
import { detectGoalTransitions, savedGoalFilters } from './renewal-goals.ts';

test('saved goal transitions require unchanged definitions, known values and the same instrument', () => {
	const previous = { ...demoMarkets.JP, session: '2026-12-10', cutoff: '2026-12-10T11:00:00Z' };
	const current = demoMarkets.JP;
	const previousCompany = { ...previous.companies[0]!, close: 999 };
	const currentCompany = { ...current.companies[0]!, close: 1001 };
	const filters = savedGoalFilters('["B"]', '100000', null);
	const inputs = {
		previous,
		current,
		previousCompany,
		currentCompany,
		filters,
		definitionUpdatedAt: Date.parse('2026-12-09')
	};
	assert.equal(detectGoalTransitions(inputs)[0]?.transition, 'GOAL_EXIT');
	assert.deepEqual(
		detectGoalTransitions({ ...inputs, definitionUpdatedAt: Date.parse('2026-12-11') }),
		[]
	);
	assert.deepEqual(
		detectGoalTransitions({ ...inputs, currentCompany: { ...currentCompany, close: null } }),
		[]
	);
	assert.deepEqual(
		detectGoalTransitions({ ...inputs, currentCompany: { ...currentCompany, id: 'another' } }),
		[]
	);
});
