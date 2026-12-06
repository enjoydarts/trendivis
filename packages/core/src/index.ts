import type { Bar, ChartPoint, Session } from '../../contracts/src/index.ts';
import { weeklyHistory, orderedSessions, priceDiscontinuity, visibleBars } from './history.ts';
import { calculateIndicators } from './indicators.ts';

export { calculateIndicators } from './indicators.ts';
export { replay, RULE_VERSION, scoreSignal, transitionSignal } from './signals.ts';
export { evaluateOutcomes, summarizeOutcomes } from './outcomes.ts';

export function chartSeries(
	bars: readonly Bar[],
	sessions: readonly Session[],
	asOf: string,
	timeframe: 'day' | 'week'
): ChartPoint[] {
	const calendar = orderedSessions(sessions);
	const visible = visibleBars(bars, calendar, asOf);

	const cutoff = Date.parse(asOf);
	const observations =
		timeframe === 'week'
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
