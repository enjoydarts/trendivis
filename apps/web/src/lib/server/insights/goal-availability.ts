import type { InsightsFilters, InsightsGoal, InsightsSnapshot } from '@trendivis/contracts';
import { evaluateInsights, insightsFx } from '@trendivis/core';
import type { InsightsSort } from '../../insights/types.ts';

export const defaultUsdBudget = 1_000;

function canEvaluateGoal(snapshot: InsightsSnapshot, goal: InsightsGoal, nativeUsBudget = false) {
	const budgetUsd =
		goal === 'B' && snapshot.market === 'US' && nativeUsBudget ? defaultUsdBudget : undefined;
	return snapshot.companies.some((company) => {
		const check = evaluateInsights(snapshot, company, { goals: [goal], budgetUsd }).checks[0];
		return check?.state === 'match' || check?.state === 'excluded';
	});
}

/** Goals are available only when every selected market has enough saved inputs to evaluate at least one company. */
export function availableInsightGoals(
	snapshots: readonly InsightsSnapshot[],
	nativeUsBudget = false
): InsightsGoal[] {
	if (snapshots.length === 0) return [];
	const goals: InsightsGoal[] = ['B', 'D', 'G', 'F', 'V', 'T'];
	return goals.filter((goal) =>
		snapshots.every((snapshot) => canEvaluateGoal(snapshot, goal, nativeUsBudget))
	);
}

/** Sorts are available only when every selected market contains saved values to order. */
export function availableInsightSorts(
	snapshots: readonly InsightsSnapshot[],
	filters: Pick<InsightsFilters, 'budgetUsd'> = {}
): InsightsSort[] {
	if (snapshots.length === 0) return [];
	const sorts: InsightsSort[] = ['code_asc'];
	const singleUsMarket = snapshots.length === 1 && snapshots[0]?.market === 'US';
	if (
		snapshots.every((snapshot) =>
			snapshot.companies.some(
				({ close }) =>
					close !== null &&
					(snapshot.market === 'JP' ||
						singleUsMarket ||
						filters.budgetUsd !== undefined ||
						insightsFx(snapshot) !== null)
			)
		)
	)
		sorts.push('cost_asc');
	if (snapshots.every((snapshot) => canEvaluateGoal(snapshot, 'D'))) sorts.push('yield_desc');
	if (
		snapshots.every((snapshot) =>
			snapshot.companies.some(
				({ close, previousAdjustedClose }) => close !== null && previousAdjustedClose !== null
			)
		)
	)
		sorts.push('change_desc');
	return sorts;
}
