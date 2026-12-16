import {
	insightsGoals,
	type InsightsCompany,
	type InsightsFilters,
	type InsightsGoal,
	type InsightsSnapshot
} from '@trendivis/contracts';
import { evaluateInsights } from '@trendivis/core';

export function savedGoalFilters(
	goalsJson: string,
	budgetYen: string | null,
	budgetUsd: string | null
): InsightsFilters {
	const goals: unknown = JSON.parse(goalsJson);
	return {
		goals: Array.isArray(goals)
			? goals.filter((value): value is InsightsGoal =>
					insightsGoals.includes(value as InsightsGoal)
				)
			: [],
		budgetYen: budgetYen === null ? undefined : Number(budgetYen),
		budgetUsd: budgetUsd === null ? undefined : Number(budgetUsd)
	};
}

export const goalTitles: Record<InsightsGoal, string> = {
	B: '予算内',
	D: '配当利回り',
	G: '成長',
	F: '財務',
	V: '割安度',
	T: '価格の傾向'
};

export function detectGoalTransitions(input: {
	previous: InsightsSnapshot;
	current: InsightsSnapshot;
	previousCompany: InsightsCompany;
	currentCompany: InsightsCompany;
	filters: InsightsFilters;
	definitionUpdatedAt: number;
}) {
	const { previous, current, previousCompany, currentCompany, filters } = input;
	if (
		previous.market !== current.market ||
		previous.session >= current.session ||
		previousCompany.id !== currentCompany.id ||
		input.definitionUpdatedAt > Date.parse(previous.cutoff)
	)
		return [];
	const before = evaluateInsights(previous, previousCompany, filters).checks;
	const after = evaluateInsights(current, currentCompany, filters).checks;
	return after.flatMap((check, index) => {
		const prior = before[index];
		if (
			!prior ||
			prior.state === 'unknown' ||
			check.state === 'unknown' ||
			prior.state === check.state
		)
			return [];
		return [
			{
				goal: check.goal,
				transition: check.state === 'match' ? ('GOAL_ENTER' as const) : ('GOAL_EXIT' as const),
				prior,
				check
			}
		];
	});
}
