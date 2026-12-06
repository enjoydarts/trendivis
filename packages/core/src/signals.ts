import type {
	Bar,
	Component,
	Direction,
	Instrument,
	Session,
	Signal
} from '../../contracts/src/index.ts';
import { calculateIndicators } from './indicators.ts';
import {
	compareRevisions,
	weeklyHistory,
	contiguousHistory,
	orderedSessions,
	visibleBars
} from './history.ts';

export const RULE_VERSION = 'v1';
const MIN_AVERAGE_VOLUME = 100;
const directions = ['bullish', 'bearish'] as const;

type ScoreInputs = {
	asOf: string;
	close: number;
	sma50: number | null;
	sma200: number | null;
	macd: number | null;
	macdSignal: number | null;
	previousMacd: number | null;
	previousMacdSignal: number | null;
	donchianHigh: number | null;
	donchianLow: number | null;
	previousClose: number;
	previousDonchianHigh: number | null;
	previousDonchianLow: number | null;
	rvol20: number | null;
	weeklyClose: number | null;
	weeklySma20: number | null;
	weeklyAsOf: string | null;
};

function component(
	family: Component['family'],
	max: number,
	asOf: string,
	values: Component['values'],
	matched: boolean
): Component {
	const evaluable = Object.values(values).every((value) => value !== null);
	const status = !evaluable ? 'unavailable' : matched ? 'matched' : 'notMatched';
	return {
		family,
		points: evaluable && matched ? max : 0,
		max,
		evaluable,
		evidenceId: family + ':' + asOf,
		reason: family + '.' + status,
		values,
		asOf
	};
}

export function scoreSignal(input: ScoreInputs, direction: Direction) {
	const bullish = direction === 'bullish';
	const beyond = (value: number | null, limit: number | null) =>
		value !== null && limit !== null && (bullish ? value > limit : value < limit);
	const breakoutLevel = bullish ? input.donchianHigh : input.donchianLow;
	const previousBreakoutLevel = bullish ? input.previousDonchianHigh : input.previousDonchianLow;
	const crossedMacd =
		beyond(input.macd, input.macdSignal) && !beyond(input.previousMacd, input.previousMacdSignal);
	const breakingOut = beyond(input.close, breakoutLevel);
	const freshBreakout =
		breakingOut &&
		previousBreakoutLevel !== null &&
		!beyond(input.previousClose, previousBreakoutLevel);
	const components = [
		component(
			'trend',
			30,
			input.asOf,
			{ close: input.close, sma50: input.sma50, sma200: input.sma200 },
			beyond(input.close, input.sma50) && beyond(input.sma50, input.sma200)
		),
		component(
			'momentum',
			25,
			input.asOf,
			{
				macd: input.macd,
				macdSignal: input.macdSignal,
				previousMacd: input.previousMacd,
				previousMacdSignal: input.previousMacdSignal
			},
			crossedMacd
		),
		component('breakout', 20, input.asOf, { close: input.close, breakoutLevel }, breakingOut),
		component(
			'confirmation',
			15,
			input.asOf,
			{ rvol20: input.rvol20 },
			input.rvol20 !== null && input.rvol20 >= 1.5
		),
		component(
			'weekly',
			10,
			input.weeklyAsOf ?? input.asOf,
			{ close: input.weeklyClose, sma20: input.weeklySma20 },
			beyond(input.weeklyClose, input.weeklySma20)
		)
	];
	const score = components.reduce((sum, item) => sum + item.points, 0);
	const coverage = components.reduce((sum, item) => sum + (item.evaluable ? item.max : 0), 0) / 100;
	const candidate = score >= 65 && coverage >= 0.8;
	const strong =
		candidate &&
		score >= 80 &&
		components.filter((item) => item.points > 0).length >= 3 &&
		freshBreakout;
	return { components, score, coverage, candidate, strong };
}

type SignalState = { phase: 'inactive' | 'candidate' | 'strong' | 'cooldown'; since: number };

export function transitionSignal(
	previous: SignalState,
	evaluation: { score: number; candidate: boolean; strong: boolean },
	sessionIndex: number
): { state: SignalState; notify: boolean } {
	if (previous.phase === 'strong' || previous.phase === 'cooldown') {
		const reset = evaluation.score < 60 || sessionIndex - previous.since >= 5;
		return {
			state: reset
				? { phase: 'inactive', since: sessionIndex }
				: { phase: 'cooldown', since: previous.since },
			notify: false
		};
	}

	const phase = evaluation.strong ? 'strong' : evaluation.candidate ? 'candidate' : 'inactive';
	return {
		state: { phase, since: phase === previous.phase ? previous.since : sessionIndex },
		notify: evaluation.strong
	};
}

function sourceRevision(history: readonly Bar[], current: Bar): string {
	const affected = history.filter(({ revision }) => revision !== current.revision);
	if (affected.length === 0) return current.revision;
	// Fingerprint mixed revisions in the exact sequence used by the calculation.
	let hash = 0xcbf29ce484222325n;
	for (const character of JSON.stringify(
		affected.map(({ session, revision }) => [session, revision])
	)) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 0x100000001b3n);
	}
	return current.revision + '-' + hash.toString(16);
}

function isLiquid(current: Bar, relativeVolume: number | null): boolean {
	if (current.volume === 0) return false;
	if (current.volume === null || relativeVolume === null) return true;
	return current.volume / relativeVolume >= MIN_AVERAGE_VOLUME;
}

export function replay(
	instrument: Instrument,
	bars: readonly Bar[],
	sessions: readonly Session[],
	asOf: string
): Signal[] {
	const cutoff = Date.parse(asOf);
	const calendar = orderedSessions(sessions);
	const closeTimes = new Map(
		calendar.map((session) => [session.date, Date.parse(session.closesAt)])
	);
	const grouped = new Map<string, Bar[]>();
	const lateArrivals: { session: string; time: number }[] = [];
	for (const bar of bars) {
		const time = Date.parse(bar.availableAt);
		const close = closeTimes.get(bar.session);
		if (close === undefined || !(time <= cutoff)) continue;
		const revisions = grouped.get(bar.session) ?? [];
		revisions.push(bar);
		grouped.set(bar.session, revisions);
		if (time > close) lateArrivals.push({ session: bar.session, time });
	}

	const initial: SignalState = { phase: 'inactive', since: 0 };
	const states: Record<Direction, SignalState> = { bullish: initial, bearish: initial };
	const signals: Signal[] = [];
	const reset = directions.map((direction) => ({
		direction,
		score: 0,
		candidate: false,
		strong: false
	}));
	for (const [index, session] of calendar.entries()) {
		const closeTime = Date.parse(session.closesAt);
		if (!(closeTime <= cutoff)) break;
		const revisions = grouped.get(session.date)?.sort(compareRevisions) ?? [];
		const firstBar = revisions[0];
		const nextSession = calendar[index + 1];
		const nextOpenTime = nextSession
			? Date.parse(nextSession.opensAt ?? nextSession.closesAt)
			: Infinity;
		const published = firstBar ? Math.max(closeTime, Date.parse(firstBar.availableAt)) : Infinity;
		const dailyCalendar = calendar.slice(0, index + 1);

		if (published >= nextOpenTime) {
			for (const item of reset)
				states[item.direction] = transitionSignal(states[item.direction], item, index).state;
			continue;
		}

		const scanTimes = new Set([published]);
		for (const arrival of lateArrivals) {
			if (
				arrival.session <= session.date &&
				arrival.time > published &&
				arrival.time < nextOpenTime
			) {
				scanTimes.add(arrival.time);
			}
		}
		const sessionSignals = new Map<Direction, string>();
		const emitted = new Set<string>();
		for (const [revisionIndex, scanTime] of [...scanTimes]
			.sort((left, right) => left - right)
			.entries()) {
			const scanAsOf = new Date(scanTime).toISOString();
			const visible = visibleBars(bars, dailyCalendar, scanAsOf);
			const history = contiguousHistory(visible, dailyCalendar);
			const current = history.at(-1);
			if (!current || history.length < 200) {
				if (revisionIndex === 0) {
					for (const item of reset)
						states[item.direction] = transitionSignal(states[item.direction], item, index).state;
				}
				continue;
			}
			const indicators = calculateIndicators(history);
			const latest = indicators.at(-1)!;
			const previous = indicators.at(-2)!;
			const historyVisible = new Map(history.map((bar) => [bar.session, bar]));
			const weekly = weeklyHistory(historyVisible, calendar).filter(
				(bar): bar is Bar => bar !== null
			);
			const lastTwentyWeeks = weekly.slice(-20);
			const completeWeekly = lastTwentyWeeks.length === 20;
			const weeklyMean = completeWeekly
				? lastTwentyWeeks.reduce((sum, bar) => sum + bar.close, 0) / 20
				: null;
			if (!completeWeekly || !isLiquid(current, latest.rvol20)) {
				if (revisionIndex === 0) {
					for (const item of reset)
						states[item.direction] = transitionSignal(states[item.direction], item, index).state;
				}
				continue;
			}

			const scores = directions.map((direction) => ({
				direction,
				...scoreSignal(
					{
						asOf: scanAsOf,
						close: latest.close,
						sma50: latest.sma50,
						sma200: latest.sma200,
						macd: latest.macd,
						macdSignal: latest.macdSignal,
						previousMacd: previous.macd,
						previousMacdSignal: previous.macdSignal,
						donchianHigh: latest.donchianHigh,
						donchianLow: latest.donchianLow,
						previousClose: previous.close,
						previousDonchianHigh: previous.donchianHigh,
						previousDonchianLow: previous.donchianLow,
						weeklyAsOf: weekly.at(-1)?.availableAt ?? null,
						weeklyClose: weekly.at(-1)?.close ?? null,
						weeklySma20: weeklyMean,
						rvol20: latest.rvol20
					},
					direction
				)
			}));
			const conflict = scores.every(({ candidate }) => candidate);
			for (const { direction, score, coverage, components, candidate, strong } of scores) {
				const evaluation = { score, candidate, strong: strong && !conflict };
				const transition = transitionSignal(states[direction], evaluation, index);
				if (revisionIndex === 0) states[direction] = transition.state;
				if (!candidate) continue;
				const revision = sourceRevision(history, current);
				const id = [instrument.id, current.session, direction, RULE_VERSION, revision]
					.map(encodeURIComponent)
					.join(':');
				const supersedes = sessionSignals.get(direction);
				if (emitted.has(id)) continue;
				emitted.add(id);
				sessionSignals.set(direction, id);
				signals.push({
					id,
					instrumentId: instrument.id,
					session: current.session,
					asOf: scanAsOf,
					direction,
					score,
					coverage,
					components,
					strong: evaluation.strong,
					notify: revisionIndex === 0 && transition.notify,
					...(supersedes ? { supersedes } : {}),
					ruleVersion: RULE_VERSION,
					revision
				});
			}
		}
	}

	return signals;
}
