import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Instrument, Session, Signal } from '../../contracts/src/index.ts';
import {
	calculateIndicators,
	chartSeries,
	evaluateOutcomes,
	replay,
	scoreSignal,
	summarizeOutcomes,
	transitionSignal
} from './index.ts';

function bar(date: string, close: number, overrides: Partial<Bar> = {}): Bar {
	return {
		session: date,
		open: close,
		high: close + 1,
		low: close - 1,
		close,
		volume: 1_000,
		adjustedClose: null,
		availableAt: date + 'T21:00:00.000Z',
		basis: 'raw',
		revision: 'fixture-v1',
		...overrides
	};
}

function sessions(dates: string[]): Session[] {
	return dates.map((date) => ({ date, closesAt: date + 'T21:00:00.000Z' }));
}

function weekdays(length: number): string[] {
	const date = new Date('2024-01-01T00:00:00Z');
	const dates: string[] = [];
	while (dates.length < length) {
		if (date.getUTCDay() >= 1 && date.getUTCDay() <= 5) dates.push(date.toISOString().slice(0, 10));
		date.setUTCDate(date.getUTCDate() + 1);
	}
	return dates;
}

test('seeds EMA with SMA and uses population variance for Bollinger bands', () => {
	const points = calculateIndicators(weekdays(40).map((date, index) => bar(date, 10 + index)));
	assert.equal(points[10]?.ema12, null);
	assert.equal(points[11]?.ema12, 15.5);
	assert.equal(points[12]?.ema12, 16.5);
	assert.equal(points[18]?.sma20, null);
	assert.equal(points[19]?.sma20, 19.5);
	assert.equal(points[19]?.bbUpper, 19.5 + 2 * Math.sqrt(33.25));
	assert.equal(points[25]?.macd, 7);
	assert.equal(points[32]?.macdSignal, null);
	assert.equal(points[33]?.macdSignal, 7);
	assert.equal(points[33]?.macdHistogram, 0);
});

test('uses Wilder warmup and handles directionless and zero-volume observations', () => {
	const flat = calculateIndicators(weekdays(30).map((date) => bar(date, 100, { volume: 0 })));
	assert.equal(flat[12]?.atr14, null);
	assert.equal(flat[13]?.atr14, 2);
	assert.equal(flat[13]?.rsi14, null);
	assert.equal(flat[14]?.rsi14, 50);
	assert.equal(flat[26]?.adx14, null);
	assert.equal(flat[27]?.adx14, 0);
	assert.equal(flat[20]?.rvol20, null);

	const climbing = calculateIndicators(weekdays(30).map((date, index) => bar(date, 100 + index)));
	assert.equal(climbing[14]?.rsi14, 100);
	assert.equal(climbing[27]?.adx14, 100);
});

test('uses only the prior 20 observations for Donchian and relative volume', () => {
	const dates = weekdays(22);
	const bars = dates.map((date, index) =>
		bar(date, index === 20 ? 200 : 100, {
			volume: index === 20 ? 2_000 : 1_000
		})
	);
	const indicators = calculateIndicators(bars);
	assert.equal(indicators[19]?.donchianHigh, null);
	assert.equal(indicators[20]?.donchianHigh, 101);
	assert.equal(indicators[20]?.donchianLow, 99);
	assert.equal(indicators[20]?.rvol20, 2);
	bars[0] = { ...bars[0]!, volume: null };
	assert.equal(calculateIndicators(bars)[20]?.rvol20, null);
});

test('weekly chart waits until the holiday-shortened week is complete and keeps volume missing', () => {
	const dates = ['2024-07-01', '2024-07-02', '2024-07-03', '2024-07-05', '2024-07-08'];
	const calendar = sessions(dates);
	const history = [
		bar(dates[0]!, 10),
		bar(dates[1]!, 12),
		bar(dates[2]!, 11, { volume: null }),
		bar(dates[3]!, 13),
		bar(dates[4]!, 14)
	];
	assert.deepEqual(chartSeries(history, calendar, '2024-07-05T20:00:00Z', 'week'), []);
	const weekly = chartSeries(history, calendar, '2024-07-08T22:00:00Z', 'week');
	assert.deepEqual(
		weekly.map(({ session, open, high, low, close, volume }) => ({
			session,
			open,
			high,
			low,
			close,
			volume
		})),
		[{ session: '2024-07-05', open: 10, high: 14, low: 9, close: 13, volume: null }]
	);
	assert.deepEqual(
		chartSeries(
			history.filter((item) => item.session !== dates[2]),
			calendar,
			'2024-07-08T22:00:00Z',
			'week'
		),
		[]
	);
});

test('weekly boundaries exclude truncated starts and accept explicit holiday-shortened final weeks', () => {
	const dates = [
		'2024-07-04',
		'2024-07-05',
		'2024-07-08',
		'2024-07-09',
		'2024-07-10',
		'2024-07-11'
	];
	const calendar = sessions(dates).map((session, index) => ({
		...session,
		...(index === dates.length - 1 ? { weekEnd: true } : {})
	}));
	const weekly = chartSeries(
		dates.map((date) => bar(date, 100)),
		calendar,
		calendar.at(-1)!.closesAt,
		'week'
	);
	assert.deepEqual(
		weekly.map(({ session }) => session),
		['2024-07-11']
	);
});

test('score counts a missing family as unavailable and requires a fresh breakout to notify', () => {
	const values = {
		asOf: '2024-07-05T21:00:00.000Z',
		close: 110,
		sma50: 100,
		sma200: 90,
		macd: 2,
		macdSignal: 1,
		previousMacd: 0,
		previousMacdSignal: 0,
		donchianHigh: 105,
		donchianLow: 85,
		previousClose: 105,
		previousDonchianHigh: 104,
		previousDonchianLow: 85,
		rvol20: null,
		weeklyClose: 110,
		weeklySma20: 95,
		weeklyAsOf: '2024-07-05T21:00:00.000Z'
	};
	const continued = scoreSignal(values, 'bullish');
	assert.equal(continued.score, 85);
	assert.equal(continued.coverage, 0.85);
	assert.equal(continued.candidate, true);
	assert.equal(continued.strong, false);
	assert.equal(scoreSignal({ ...values, previousClose: 104 }, 'bullish').strong, true);
	assert.equal(scoreSignal({ ...values, close: 100, sma50: null }, 'bullish').candidate, false);
});

test('notification rearms only after an inactive session and does not repeat for continuous breaks', () => {
	const strong = { score: 90, candidate: true, strong: true };
	const weak = { score: 55, candidate: false, strong: false };
	let transition = transitionSignal({ phase: 'inactive', since: 0 }, strong, 1);
	assert.equal(transition.notify, true);
	transition = transitionSignal(transition.state, strong, 2);
	assert.equal(transition.notify, false);
	assert.equal(transition.state.phase, 'cooldown');
	transition = transitionSignal(transition.state, strong, 6);
	assert.equal(transition.notify, false);
	assert.equal(transition.state.phase, 'inactive');
	assert.equal(transitionSignal(transition.state, strong, 7).notify, true);
	assert.equal(transitionSignal(transition.state, weak, 7).state.phase, 'inactive');
});

const instrument: Instrument = {
	id: '601953b5-6c00-4c69-9cac-3b28831d269f',
	provider: 'eodhd',
	symbol: 'TEST',
	name: 'Test instrument',
	market: 'US',
	mic: 'XNYS',
	timezone: 'America/New_York',
	currency: 'USD',
	asset: 'stock'
};

test('replays deterministic signals and ignores future or unavailable bars', () => {
	const dates = weekdays(245);
	const calendar = sessions(dates);
	const bars = dates.map((date, index) => {
		const trend = 100 + index / 5;
		const close = index === 229 ? trend + 30 : index >= 223 && index < 229 ? trend - 10 : trend;
		return bar(date, close, { volume: index === 229 ? 4_000 : 1_000 });
	});
	const scanTime = calendar[229]!.closesAt;
	const signals = replay(instrument, bars, calendar, scanTime);
	assert.equal(signals.length, 1);
	assert.equal(signals[0]?.session, dates[229]);
	assert.equal(signals[0]?.direction, 'bullish');
	assert.equal(signals[0]?.score, 100);
	assert.equal(signals[0]?.notify, true);
	assert.deepEqual(signals, replay(instrument, bars.slice(0, 230), calendar, scanTime));

	const late: Bar = { ...bars[229]!, availableAt: calendar[230]!.closesAt };
	assert.deepEqual(replay(instrument, [...bars.slice(0, 229), late], calendar, scanTime), []);
	assert.deepEqual(
		replay(
			instrument,
			bars.filter((item) => item.session !== dates[216]),
			calendar,
			scanTime
		),
		[]
	);
	const differentBasis: Bar = { ...bars[228]!, basis: 'split_adjusted' };
	assert.deepEqual(
		replay(instrument, [...bars.slice(0, 228), differentBasis, bars[229]!], calendar, scanTime),
		[]
	);
});

test('outcomes enter at next market session open and distinguish pending and missing', () => {
	const dates = [
		'2024-07-03',
		'2024-07-05',
		'2024-07-08',
		'2024-07-09',
		'2024-07-10',
		'2024-07-11'
	];
	const calendar = sessions(dates);
	const signal: Signal = {
		id: 'signal',
		instrumentId: instrument.id,
		session: dates[0]!,
		asOf: calendar[0]!.closesAt,
		direction: 'bearish',
		score: 100,
		coverage: 1,
		ruleVersion: 'v1',
		revision: 'fixture-v1',
		components: [],
		strong: true,
		notify: true
	};
	const next = bar(dates[1]!, 90, { open: 100, high: 105, low: 85 });
	const history = [
		bar(dates[0]!, 112),
		next,
		bar(dates[2]!, 91),
		bar(dates[3]!, 92),
		bar(dates[4]!, 93)
	];
	const outcomes = evaluateOutcomes(signal, history, calendar, calendar[5]!.closesAt);
	assert.deepEqual(outcomes[0], {
		horizon: 1,
		status: 'complete',
		entrySession: dates[1],
		exitSession: dates[1],
		returnPct: -10,
		directionalReturnPct: 10,
		maePct: -5,
		mfePct: 15,
		benchmarkPct: null
	});
	assert.equal(outcomes[1]?.status, 'missing');
	assert.equal(outcomes[2]?.status, 'pending');
	assert.equal(
		evaluateOutcomes(signal, history, calendar, '2024-07-05T20:59:59Z')[0]?.status,
		'pending'
	);
	assert.equal(
		evaluateOutcomes(
			signal,
			[history[0]!, { ...next, basis: 'split_adjusted' }],
			calendar,
			calendar[5]!.closesAt
		)[0]?.status,
		'censored'
	);
	assert.deepEqual(summarizeOutcomes(outcomes), {
		count: 1,
		excluded: 1,
		pending: 2,
		meanPct: -10,
		medianPct: -10,
		directionalAccuracy: 1,
		meanMaePct: -5,
		meanMfePct: 15,
		p25Pct: -10,
		p75Pct: -10,
		meanBenchmarkExcessPct: null
	});
});

test('censors next-open outcomes when the signal was published after that open', () => {
	const calendar = [
		{ date: '2024-07-03', closesAt: '2024-07-03T21:00:00Z' },
		{ date: '2024-07-05', opensAt: '2024-07-05T13:30:00Z', closesAt: '2024-07-05T21:00:00Z' }
	];
	const signal: Signal = {
		id: 'late',
		instrumentId: instrument.id,
		session: '2024-07-03',
		asOf: '2024-07-05T14:00:00Z',
		direction: 'bullish',
		score: 100,
		coverage: 1,
		ruleVersion: 'v1',
		revision: 'fixture-v1',
		components: [],
		strong: true,
		notify: false
	};
	const history = [bar('2024-07-03', 100, { availableAt: signal.asOf }), bar('2024-07-05', 102)];
	assert.equal(
		evaluateOutcomes(signal, history, calendar, '2024-07-05T22:00:00Z')[0]?.status,
		'censored'
	);
});

test('a delayed close cannot create a signal after the next scheduled open', () => {
	const dates = weekdays(245);
	const calendar = sessions(dates).map(({ date, closesAt }) => ({
		date,
		closesAt,
		opensAt: date + 'T13:30:00Z'
	}));
	const bars = dates.map((date, index) => {
		const trend = 100 + index / 5;
		if (index === 229)
			return bar(date, trend + 30, { volume: 4_000, availableAt: dates[230] + 'T15:00:00Z' });
		return bar(date, index >= 223 && index < 229 ? trend - 10 : trend);
	});
	assert.deepEqual(replay(instrument, bars, calendar, dates[230] + 'T16:00:00Z'), []);
});

test('outcomes compare identical entry and exit sessions with an optional benchmark', () => {
	const calendar = sessions(['2024-07-01', '2024-07-02']);
	const signal: Signal = {
		id: 'benchmark',
		instrumentId: instrument.id,
		session: '2024-07-01',
		asOf: '2024-07-01T21:00:00Z',
		direction: 'bullish',
		score: 100,
		coverage: 1,
		ruleVersion: 'v1',
		revision: 'fixture-v1',
		components: [],
		strong: true,
		notify: true
	};
	const bars = [bar('2024-07-01', 100), bar('2024-07-02', 110, { open: 100, low: 100 })];
	const results = evaluateOutcomes(signal, bars, calendar, '2024-07-02T23:00:00Z', [
		bar('2024-07-01', 200),
		bar('2024-07-02', 103, { open: 100, low: 100 })
	]);
	assert.equal(results[0]?.returnPct, 10);
	assert.equal(results[0]?.benchmarkPct, 3);
	assert.equal(summarizeOutcomes(results).meanBenchmarkExcessPct, 7);
});

test('a missing week does not silently count as a consecutive weekly indicator observation', () => {
	const dates = weekdays(22 * 5);
	const bars = dates.map((date) => bar(date, 100)).filter(({ session }) => session !== dates[53]);
	const calendar = sessions(dates);
	const weekly = chartSeries(bars, calendar, calendar.at(-1)!.closesAt, 'week');
	assert.equal(weekly.length, 21);
	assert.equal(weekly.at(-1)?.sma20, null);
});

test('a corrected price creates a separate signal revision and does not repeat its notification', () => {
	const dates = weekdays(245);
	const calendar = sessions(dates);
	const bars = dates.map((date, index) => {
		const trend = 100 + index / 5;
		if (index === 229) return bar(date, trend + 30, { volume: 4_000 });
		return bar(date, index >= 223 && index < 229 ? trend - 10 : trend);
	});
	const corrected = bar(dates[229]!, 174, {
		volume: 4_000,
		availableAt: dates[229] + 'T22:00:00.000Z',
		revision: 'fixture-v2'
	});
	const original = replay(instrument, bars, calendar, calendar[229]!.closesAt);
	const revised = replay(instrument, [corrected, ...bars], calendar, corrected.availableAt);
	assert.equal(original.length, 1);
	assert.equal(revised.length, 2);
	assert.deepEqual(revised[0], original[0]);
	assert.notEqual(revised[1]?.id, original[0]?.id);
	assert.equal(revised[1]?.notify, false);
	assert.equal(revised[1]?.supersedes, original[0]?.id);
});

test('a late revision of a historical bar rescans the current signal before the next open', () => {
	const dates = weekdays(245);
	const calendar = sessions(dates).map((session) => ({
		...session,
		opensAt: session.date + 'T13:30:00Z'
	}));
	const bars = dates.map((date, index) => {
		const trend = 100 + index / 5;
		if (index === 229) return bar(date, trend + 30, { volume: 4_000 });
		return bar(date, index >= 223 && index < 229 ? trend - 10 : trend);
	});
	const availableAt = dates[229] + 'T22:00:00.000Z';
	const corrected = bar(dates[220]!, 143, { availableAt, revision: 'fixture-v2' });
	const original = replay(instrument, bars, calendar, calendar[229]!.closesAt);
	const revised = replay(instrument, [corrected, ...bars], calendar, availableAt);
	assert.equal(original.length, 1);
	assert.equal(revised.length, 2);
	assert.deepEqual(revised[0], original[0]);
	assert.equal(revised[1]?.session, dates[229]);
	assert.equal(revised[1]?.asOf, availableAt);
	assert.equal(revised[1]?.supersedes, original[0]?.id);
	assert.equal(revised[1]?.notify, false);
});
