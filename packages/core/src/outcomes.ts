import type { Bar, Outcome, OutcomeSummary, Session, Signal } from '../../contracts/src/index.ts';
import { orderedSessions, priceDiscontinuity, visibleBars } from './history.ts';

const horizons = [1, 5, 20, 60] as const;

function priceChange(price: number, reference: number): number {
	return ((price - reference) / reference) * 100;
}

function uninterrupted(bars: readonly Bar[], previous: Bar | undefined): boolean {
	let priorBar = previous;
	for (const bar of bars) {
		if (priorBar && priceDiscontinuity(priorBar, bar)) return false;
		priorBar = bar;
	}
	return true;
}

export function evaluateOutcomes(
	signal: Signal,
	bars: readonly Bar[],
	sessions: readonly Session[],
	asOf: string,
	benchmarkBars: readonly Bar[] = []
): Outcome[] {
	const calendar = orderedSessions(sessions);
	const dates = new Set(calendar.map(({ date }) => date));
	const following = dates.has(signal.session)
		? calendar.filter(({ date }) => date > signal.session)
		: [];
	const available = visibleBars(bars, calendar, asOf);
	const benchmarks = visibleBars(benchmarkBars, calendar, asOf);
	const signalBar = visibleBars(bars, calendar, signal.asOf).get(signal.session);

	return horizons.map((horizon): Outcome => {
		const maturity = following[horizon - 1];
		const outcome: Outcome = {
			horizon,
			status: 'pending',
			entrySession: following[0]?.date ?? null,
			exitSession: maturity?.date ?? null,
			returnPct: null,
			directionalReturnPct: null,
			maePct: null,
			mfePct: null,
			benchmarkPct: null
		};
		if (!dates.has(signal.session)) return { ...outcome, status: 'censored' };
		if (
			!maturity ||
			Date.parse(maturity.closesAt) > Date.parse(asOf) ||
			Date.parse(signal.asOf) > Date.parse(asOf)
		) {
			return outcome;
		}
		const entry = following[0]!;
		if (Date.parse(signal.asOf) >= Date.parse(entry.opensAt ?? entry.closesAt)) {
			return { ...outcome, status: 'censored' };
		}

		const window = following.slice(0, horizon);
		const observations = window.flatMap(({ date }) => {
			const bar = available.get(date);
			return bar ? [bar] : [];
		});
		const first = observations[0];
		const last = observations.at(-1);
		if (!first || !last || observations.length !== horizon)
			return { ...outcome, status: 'missing' };
		if (!uninterrupted(observations, signalBar)) {
			return { ...outcome, status: 'censored' };
		}

		const bearish = signal.direction === 'bearish';
		const lowest = Math.min(...observations.map(({ low }) => low));
		const highest = Math.max(...observations.map(({ high }) => high));
		const returnPct = priceChange(last.close, first.open);
		const adverseMove = bearish ? first.open - highest : lowest - first.open;
		const favorableMove = bearish ? first.open - lowest : highest - first.open;
		const benchmarkWindow = window.flatMap(({ date }) => {
			const bar = benchmarks.get(date);
			return bar ? [bar] : [];
		});
		const benchmarkFirst = benchmarkWindow[0];
		const benchmarkLast = benchmarkWindow.at(-1);
		return {
			...outcome,
			status: 'complete',
			returnPct,
			directionalReturnPct: bearish && returnPct !== 0 ? -returnPct : returnPct,
			maePct: (adverseMove / first.open) * 100,
			mfePct: (favorableMove / first.open) * 100,
			benchmarkPct:
				benchmarkFirst &&
				benchmarkLast &&
				benchmarkWindow.length === horizon &&
				uninterrupted(benchmarkWindow, undefined)
					? priceChange(benchmarkLast.close, benchmarkFirst.open)
					: null
		};
	});
}

function average(values: readonly number[]): number | null {
	return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function quantile(sorted: readonly number[], fraction: number): number | null {
	if (sorted.length === 0) return null;
	const index = (sorted.length - 1) * fraction;
	const start = sorted[Math.floor(index)]!;
	const end = sorted[Math.ceil(index)]!;
	return start + (end - start) * (index % 1);
}

export function summarizeOutcomes(outcomes: readonly Outcome[]): OutcomeSummary {
	const complete = outcomes.filter(({ status }) => status === 'complete');
	const pending = outcomes.filter(({ status }) => status === 'pending').length;
	const returns = complete
		.flatMap(({ returnPct }) => (returnPct === null ? [] : [returnPct]))
		.sort((a, b) => a - b);
	return {
		count: complete.length,
		excluded: outcomes.length - complete.length - pending,
		pending,
		meanPct: average(returns),
		medianPct: quantile(returns, 0.5),
		directionalAccuracy: average(
			complete.flatMap(({ directionalReturnPct }) =>
				directionalReturnPct === null ? [] : [Number(directionalReturnPct > 0)]
			)
		),
		meanMaePct: average(complete.flatMap(({ maePct }) => (maePct === null ? [] : [maePct]))),
		meanMfePct: average(complete.flatMap(({ mfePct }) => (mfePct === null ? [] : [mfePct]))),
		p25Pct: quantile(returns, 0.25),
		p75Pct: quantile(returns, 0.75),
		meanBenchmarkExcessPct: average(
			complete.flatMap(({ returnPct, benchmarkPct }) =>
				returnPct === null || benchmarkPct === null ? [] : [returnPct - benchmarkPct]
			)
		)
	};
}
