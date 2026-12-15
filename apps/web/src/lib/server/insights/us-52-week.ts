import { adjustInsightsCloses } from '@trendivis/core';
import type { UsUniverseRawBar, UsUniverseSplit } from './us-universe-store.ts';

/** Highest split-adjusted daily close over the 364 calendar days ending at session.
 * Every scheduled session and the split history must be covered to return a value. */
export function calculateUs52WeekHigh(input: {
	session: string;
	coveredFrom: string;
	splitCoverageFrom?: string;
	tradingSessions: readonly string[];
	bars: readonly Pick<UsUniverseRawBar, 'session' | 'close'>[];
	splits: readonly UsUniverseSplit[];
}): number | null {
	const start = new Date(`${input.session}T00:00:00Z`);
	start.setUTCDate(start.getUTCDate() - 363);
	const from = start.toISOString().slice(0, 10);
	const expected = input.tradingSessions.filter((date) => date >= from && date <= input.session);
	if (
		input.coveredFrom > from ||
		(input.splitCoverageFrom ?? input.coveredFrom) > from ||
		!expected.length ||
		expected.at(-1) !== input.session
	)
		return null;
	const bars = new Map<string, number>();
	for (const bar of input.bars) {
		if (
			bar.session >= from &&
			bar.session <= input.session &&
			Number.isFinite(bar.close) &&
			bar.close > 0
		) {
			if (bars.has(bar.session)) return null;
			bars.set(bar.session, bar.close);
		}
	}
	if (expected.some((date) => !bars.has(date))) return null;
	const adjusted = adjustInsightsCloses(
		expected.map((date) => ({ date, close: bars.get(date)! })),
		input.splits,
		input.session
	);
	if (adjusted.some(({ close }) => close === null)) return null;
	const high = Math.max(...(adjusted.map(({ close }) => close!) as number[]));
	return Number.isFinite(high) ? high : null;
}

/** Reusable from the daily publisher and historical snapshot rebuild tools. */
export function deriveUs52WeekData(input: {
	session: string;
	capture: {
		from: string;
		splitsFrom?: string;
		bars: readonly Pick<UsUniverseRawBar, 'session' | 'close' | 'volume'>[];
		splits: readonly UsUniverseSplit[];
	};
	tradingSessions: readonly string[];
}) {
	const high52Week = calculateUs52WeekHigh({
		session: input.session,
		coveredFrom: input.capture.from,
		splitCoverageFrom: input.capture.splitsFrom,
		tradingSessions: input.tradingSessions,
		bars: input.capture.bars,
		splits: input.capture.splits
	});
	const from = new Date(`${input.session}T00:00:00Z`);
	from.setUTCDate(from.getUTCDate() - 363);
	const dates = new Set(
		input.tradingSessions.filter(
			(date) => date >= from.toISOString().slice(0, 10) && date <= input.session
		)
	);
	const adjusted = new Map(
		adjustInsightsCloses(
			input.capture.bars.map(({ session, close }) => ({ date: session, close })),
			input.capture.splits,
			input.session
		).map(({ date, close }) => [date, close])
	);
	const barByDate = new Map(input.capture.bars.map((bar) => [bar.session, bar]));
	const recentSessions = input.tradingSessions.filter((date) => dates.has(date)).slice(-30);
	const splitsFrom = input.capture.splitsFrom ?? input.capture.from;
	const recent = recentSessions.map((date) => {
		const bar = barByDate.get(date);
		return {
			session: date,
			volume: bar && Number.isFinite(bar.volume) && bar.volume >= 0 ? bar.volume : null,
			splitAdjustedClose: date >= splitsFrom ? (adjusted.get(date) ?? null) : null
		};
	});
	const recentWindowStart = recentSessions[0] ?? input.session;
	const recentVolumesCovered =
		input.capture.from <= recentWindowStart &&
		splitsFrom <= recentWindowStart &&
		!input.capture.splits.some(
			({ session }) => session >= recentWindowStart && session <= input.session
		);
	const recentVolumes =
		recentVolumesCovered && recent.every(({ volume }) => volume !== null)
			? recent.map(({ volume }) => volume)
			: recent.map(() => null);
	return {
		high52Week,
		latestClose: barByDate.get(input.session)?.close ?? null,
		recentVolumes,
		recentSplitAdjustedCloses: recent.map(({ splitAdjustedClose }) => splitAdjustedClose)
	};
}
