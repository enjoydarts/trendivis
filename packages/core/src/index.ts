import type { Bar, ChartPoint, Session } from '../../contracts/src/index.ts';
import { weeklyHistory, orderedSessions, priceDiscontinuity, visibleBars } from './history.ts';
import { calculateIndicators } from './indicators.ts';
import { monthlyHistory } from './monthly-history.ts';

export { calculateIndicators } from './indicators.ts';
export { replay, RULE_VERSION, scoreSignal, transitionSignal } from './signals.ts';
export { evaluateOutcomes, summarizeOutcomes } from './outcomes.ts';

export function chartSeries(
	bars: readonly Bar[],
	sessions: readonly Session[],
	asOf: string,
	timeframe: 'day' | 'week' | 'month'
): ChartPoint[] {
	const calendar = orderedSessions(sessions);
	const visible = visibleBars(bars, calendar, asOf);

	const cutoff = Date.parse(asOf);
	const observations =
		timeframe === 'month'
			? monthlyHistory(visible, calendar)
			: timeframe === 'week'
				? weeklyHistory(visible, calendar)
				: calendar
						.filter(({ closesAt }) => Date.parse(closesAt) <= cutoff)
						.map(({ date }) => visible.get(date));
	const segments: Bar[][] = [];
	let segment: Bar[] = [];
	for (const current of observations) {
		const preceding = segment.at(-1);
		if (!current || (preceding && priceDiscontinuity(preceding, current))) {
			if (segment.length > 0) segments.push(segment);
			segment = [];
		}
		if (current) segment.push(current);
	}
	if (segment.length > 0) segments.push(segment);
	return segments.flatMap(calculateIndicators);
}

export * from './analysis-v03.ts';
export {
	evaluateV03Backtest,
	evaluateV03Holdout,
	evaluateV03ProspectiveHoldout,
	evaluateV03ProspectiveWalkForward,
	planV03ProspectiveWalkForward,
	summarizeV03ProspectiveCohorts,
	V03_HOLDOUT_VERSION,
	V03_PROSPECTIVE_HOLDOUT_VERSION,
	V03_PROSPECTIVE_WALK_FORWARD_VERSION
} from './v03-outcomes.ts';
export type {
	V03BacktestInput,
	V03BacktestReport,
	V03HoldoutReport,
	V03HoldoutSettings,
	V03ProspectiveCohort,
	V03ProspectiveEvent,
	V03ProspectiveHorizon,
	V03ProspectiveHoldoutEvent,
	V03ProspectiveHoldoutInput,
	V03ProspectiveHoldoutReport,
	V03ProspectiveOutcome,
	V03ProspectiveWalkForwardPlan,
	V03ProspectiveWalkForwardReport
} from './v03-outcomes.ts';
export {
	previewV03Notifications,
	V03_NOTIFICATION_COOLDOWN_SESSIONS
} from './v03-notifications.ts';
export type { V03NotificationPreview } from './v03-notifications.ts';
export * from './insights.ts';
export { insightsSectorName } from './insights-sectors.ts';
