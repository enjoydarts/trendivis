import type { Bar, Session } from '../../contracts/src/index.ts';

export function orderedSessions(sessions: readonly Session[]): Session[] {
	return [...sessions].sort((left, right) => left.date.localeCompare(right.date));
}

export function visibleBars(
	bars: readonly Bar[],
	sessions: readonly Session[],
	asOf: string
): Map<string, Bar> {
	const cutoff = Date.parse(asOf);
	const closed = new Set(
		sessions.filter((item) => Date.parse(item.closesAt) <= cutoff).map(({ date }) => date)
	);
	const visible = new Map<string, Bar>();
	for (const bar of bars) {
		if (!closed.has(bar.session) || !(Date.parse(bar.availableAt) <= cutoff)) continue;
		const previous = visible.get(bar.session);
		if (!previous || compareRevisions(bar, previous) > 0) visible.set(bar.session, bar);
	}
	return visible;
}

export function compareRevisions(left: Bar, right: Bar): number {
	return (
		Date.parse(left.availableAt) - Date.parse(right.availableAt) ||
		left.revision.localeCompare(right.revision)
	);
}

export function priceDiscontinuity(previous: Bar, current: Bar): boolean {
	if (previous.basis !== current.basis) return true;
	if (current.basis !== 'raw') return false;

	if (current.adjustedClose !== null && previous.adjustedClose !== null) {
		const currentFactor = current.adjustedClose / current.close;
		const previousFactor = previous.adjustedClose / previous.close;
		const factorChange = currentFactor / previousFactor;
		if (factorChange < 0.8 || factorChange > 1.25) return true;
	}
	const openingRatio = current.open / previous.close;
	return openingRatio < 0.65 || openingRatio > 1.55;
}

function monday(session: string): string {
	const date = new Date(session + 'T00:00:00Z');
	date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
	return date.toISOString().slice(0, 10);
}

export function weeklyHistory(
	bars: ReadonlyMap<string, Bar>,
	calendar: readonly Session[]
): (Bar | null)[] {
	const weeks = new Map<string, Session[]>();
	for (const item of calendar) {
		const key = monday(item.date);
		const week = weeks.get(key) ?? [];
		week.push(item);
		weeks.set(key, week);
	}

	return [...weeks.values()].map((week, index) => {
		const firstSession = week[0];
		const lastSession = week.at(-1);
		if (!firstSession || !lastSession) return null;
		// Calendar slices need explicit coverage for shortened boundary weeks.
		const startsWeek = firstSession.weekStart ?? monday(firstSession.date) === firstSession.date;
		const endsWeek =
			lastSession.weekEnd ?? new Date(lastSession.date + 'T00:00:00Z').getUTCDay() === 5;
		if ((index === 0 && !startsWeek) || (index === weeks.size - 1 && !endsWeek)) return null;
		const weekBars = week.flatMap(({ date }) => {
			const bar = bars.get(date);
			return bar ? [bar] : [];
		});
		const first = weekBars[0];
		const last = weekBars.at(-1);
		if (
			!first ||
			!last ||
			weekBars.length !== week.length ||
			weekBars.some((bar, day) => day > 0 && priceDiscontinuity(weekBars[day - 1]!, bar))
		)
			return null;

		const volumes = weekBars.flatMap(({ volume }) => (volume === null ? [] : [volume]));
		const lastAvailableAt = weekBars.reduce(
			(latest, bar) =>
				Date.parse(bar.availableAt) > Date.parse(latest) ? bar.availableAt : latest,
			lastSession.closesAt
		);
		return {
			session: last.session,
			open: first.open,
			high: Math.max(...weekBars.map(({ high }) => high)),
			low: Math.min(...weekBars.map(({ low }) => low)),
			close: last.close,
			volume:
				volumes.length === weekBars.length ? volumes.reduce((sum, value) => sum + value, 0) : null,
			adjustedClose: last.adjustedClose,
			availableAt: lastAvailableAt,
			basis: first.basis,
			revision: last.revision
		};
	});
}

export function contiguousHistory(
	bars: ReadonlyMap<string, Bar>,
	calendar: readonly Session[]
): Bar[] {
	let history: Bar[] = [];
	for (const { date } of calendar) {
		const bar = bars.get(date);
		if (!bar) {
			history = [];
			continue;
		}
		const previous = history.at(-1);
		if (previous && priceDiscontinuity(previous, bar)) history = [];
		history.push(bar);
	}
	return history;
}
