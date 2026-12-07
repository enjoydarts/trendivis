import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Session, SignalEvent } from '../../contracts/src/index.ts';
import {
	evaluateV03Backtest,
	summarizeV03ProspectiveCohorts,
	type V03BacktestObservation,
	type V03ProspectiveEvent,
	type V03ProspectiveOutcome
} from './v03-outcomes.ts';

const days = ['2024-07-03', '2024-07-05', '2024-07-08', '2024-07-09', '2024-07-10', '2024-07-11'];
const calendar: Session[] = days.map((date) => ({
	date,
	opensAt: `${date}T13:30:00Z`,
	closesAt: `${date}T20:00:00Z`
}));
const asOf = calendar[5].closesAt;
const history = calendar.map(({ date, closesAt }, index): Bar => ({
	session: date,
	open: index ? 100 : 80,
	close: index ? 105 + index : 90,
	high: index ? 120 : 90,
	low: index ? 96 : 80,
	availableAt: closesAt,
	volume: 100,
	adjustedClose: null,
	basis: 'split_adjusted',
	revision: '1'
}));
const observation = (
	eventId: string,
	overrides: Partial<SignalEvent> = {}
): V03BacktestObservation => ({
	event: {
		event_id: eventId,
		instrument_id: 'US:010A',
		strategy_id: 'breakout_20',
		strategy_version: 'test-s1',
		engine_version: 'test-e1',
		data_revision: 'test-d1',
		event_date: days[0],
		observed_date: days[0],
		observed_at: calendar[0].closesAt,
		direction: 'bull',
		score: 85,
		quality_flags: [],
		evidence_ids: [],
		...overrides
	},
	bars: history
});

const evaluate = (
	observations: V03BacktestObservation[],
	extra: { asOf?: string; benchmark?: Bar[]; costBps?: number; slippageBps?: number } = {}
) => evaluateV03Backtest({ asOf, calendar, benchmark: [], observations, ...extra });

test('reports four trading-session horizons with distinct descriptive and next-open returns', () => {
	const benchmark = history.map((bar) => ({ ...bar, close: bar.session === days[0] ? 90 : 103 }));
	const result = evaluate([observation('base')], { benchmark, costBps: 20, slippageBps: 10 });
	assert.deepEqual(
		result.rows.map(({ horizon }) => horizon),
		[1, 5, 20, 60]
	);
	const [first, fifth, twentieth] = result.rows;
	assert.equal(first.eventId, 'base');
	assert.equal(first.entrySession, days[1]);
	assert.equal(first.exitSession, days[1]);
	assert.equal(first.status, 'complete');
	assert.equal(first.returnPct, 6);
	assert.equal(first.netDirectionalReturnPct, 5.7);
	assert.equal(first.benchmarkPct, 3);
	assert.equal(first.benchmarkExcessPct, 2.7);
	assert.equal(first.maePct, -4);
	assert.equal(first.mfePct, 20);
	assert.ok(Math.abs(first.closeToClosePct! - 17.7777777778) < 1e-8);
	assert.equal(fifth.exitSession, days[5]);
	assert.equal(fifth.status, 'complete');
	assert.equal(twentieth.reason, 'awaiting_calendar');
	assert.equal(result.horizons[0].count, 1);
	assert.equal(result.horizons[0].medianPct, 5.7);
});

test('delayed observation skips passed opens and uses strictly earlier AI results', () => {
	const later = observation('later', { observed_at: '2024-07-05T13:30:00.000001Z' });
	const ai = { ...later, researchAvailableAt: '2024-07-08T13:29:59.999999Z' };
	const exactlyAtOpen = {
		...later,
		event: { ...later.event, event_id: 'same-instant-ai' },
		researchAvailableAt: '2024-07-08T13:30:00.000000Z'
	};
	const lowerScore = observation('low', { score: 55 });
	const result = evaluate([exactlyAtOpen, lowerScore, ai]);
	const row = result.rows.find(({ eventId, horizon }) => eventId === 'later' && horizon === 1);
	assert.equal(row?.entrySession, days[2]);
	assert.equal(row.aiAvailableAtEntry, true);
	assert.equal(
		result.rows.find(({ eventId }) => eventId === 'same-instant-ai')?.aiAvailableAtEntry,
		false
	);
	assert.deepEqual(
		result.cohorts.map(({ kind, observationCount }) => [kind, observationCount]),
		[
			['trigger', 3],
			['trigger_score', 2],
			['trigger_score_ai', 1]
		]
	);
	const preopen = observation('micro', { observed_at: '2024-07-05T13:29:59.999999Z' });
	assert.equal(evaluate([preopen]).rows[0].entrySession, days[1]);
});

test('distinguishes unfilled entries, missing holding data and censored delistings', () => {
	const halted = { ...observation('halted'), unfillableSessions: { [days[1]]: 'halted' } as const };
	const missing = {
		...observation('missing'),
		bars: history.filter(({ session }) => session !== days[2])
	};
	const delisted = { ...observation('delisted'), delistedAt: days[2] };
	const result = evaluate([missing, halted, delisted]);
	const row = (eventId: string, horizon: number) =>
		result.rows.find((item) => item.eventId === eventId && item.horizon === horizon);
	assert.equal(row('halted', 1)?.status, 'unfilled');
	assert.equal(row('halted', 1)?.reason, 'halted');
	assert.equal(row('halted', 1)?.returnPct, null);
	assert.ok(row('halted', 1)?.closeToClosePct);
	assert.equal(row('missing', 5)?.status, 'missing');
	assert.equal(row('missing', 5)?.reason, 'holding_bar_unavailable');
	assert.equal(row('delisted', 1)?.status, 'complete');
	assert.equal(row('delisted', 5)?.status, 'censored');
	assert.equal(row('delisted', 5)?.reason, 'delisted');
});

test('rejects a raw split and evaluates a consistent adjusted basis', () => {
	const raw = history.map((bar, index): Bar => ({
		...bar,
		basis: 'raw',
		open: index ? bar.open : 180,
		high: index ? bar.high : 182,
		low: index ? bar.low : 155,
		close: index ? bar.close : 180,
		adjustedClose: index ? bar.close : bar.close / 2
	}));
	const result = evaluate([
		{ ...observation('raw'), bars: raw },
		observation('adjusted', { direction: 'bear' })
	]);
	const priceSplit = result.rows.find(({ eventId }) => eventId === 'raw');
	assert.equal(priceSplit?.status, 'censored');
	assert.equal(priceSplit.reason, 'price_discontinuity');
	assert.equal(priceSplit.closeToClosePct, null);
	const adjusted = result.rows.find(({ eventId }) => eventId === 'adjusted');
	assert.equal(adjusted?.status, 'complete');
	assert.equal(adjusted.directionalReturnPct, -6);
	assert.equal(adjusted.maePct, -20);
	assert.equal(adjusted.mfePct, 4);
});

test('as-of replays ignore future observations, corrections and results without changing ordering', () => {
	const cutoff = '2024-07-05T20:00:00.000001Z';
	const corrected: Bar = {
		...history[1],
		close: 110,
		availableAt: '2024-07-05T20:00:00.000002Z',
		revision: '2'
	};
	const current = { ...observation('current'), bars: [...history, corrected] };
	const future = observation('future', { observed_at: '2024-07-05T20:00:00.000002Z' });
	const prefix = { ...current, bars: history.slice(0, 2) };
	const result = evaluate([future, current], { asOf: cutoff });
	assert.deepEqual(result, evaluate([prefix], { asOf: cutoff }));
	assert.equal(result.rows[0].returnPct, 6);
	assert.equal(result.rows[1].status, 'pending');
	assert.equal(evaluate([current], { asOf }).rows[0].returnPct, 10);
	assert.deepEqual(evaluate([current, future]), evaluate([future, current]));
	const futureRevision = { ...future, event: { ...future.event, event_id: 'current' } };
	assert.deepEqual(evaluate([futureRevision, current], { asOf: cutoff }), result);
});

test('an intervening no-trade day cannot be substituted by indicative OHLC', () => {
	const halted: V03BacktestObservation = {
		...observation('intermediate-halt'),
		unfillableSessions: { [days[2]]: 'halted' }
	};
	const report = evaluate([halted]);
	assert.equal(report.rows[0].status, 'complete');
	assert.equal(report.rows[1].status, 'missing');
	assert.equal(report.rows[1].reason, 'holding_bar_unavailable');
});

const japanCalendar: Session[] = ['2024-09-13', '2024-09-17', '2024-09-18'].map((date) => ({
	date,
	opensAt: `${date}T00:00:00Z`,
	closesAt: `${date}T06:00:00Z`
}));
const japanHistory = japanCalendar.map(({ date, closesAt }, index) => ({
	...history[index],
	session: date,
	availableAt: closesAt
}));
const japanEvent = observation('japan', {
	instrument_id: 'jquants:73000',
	event_date: japanCalendar[0].date,
	observed_date: japanCalendar[0].date,
	observed_at: japanCalendar[0].closesAt
}).event;

function prospective(
	observations: readonly V03BacktestObservation[],
	cutoff = japanCalendar[2].closesAt
) {
	return evaluateV03Backtest({
		asOf: cutoff,
		calendar: japanCalendar,
		benchmark: [],
		observations,
		costBps: 15,
		slippageBps: 10
	});
}

test('selects the first JP session open strictly after both observation and publication', () => {
	const candidates = [
		['a:holiday', '2024-09-16T05:00:00Z', japanCalendar[1].date],
		['b:before-open', '2024-09-16T23:59:59.999999Z', japanCalendar[1].date],
		['c:at-open', '2024-09-17T00:00:00.000000+00:00', japanCalendar[2].date],
		['d:after-open', '2024-09-17T00:00:00.000001Z', japanCalendar[2].date],
		['e:later-observation', '2024-09-16T05:00:00Z', japanCalendar[2].date]
	];
	const result = prospective(
		candidates.map(([id, publishedAt]) => ({
			event: {
				...japanEvent,
				event_id: id,
				...(id === 'e:later-observation'
					? { observed_date: japanCalendar[1].date, observed_at: japanCalendar[1].opensAt }
					: {})
			},
			bars: japanHistory,
			publishedAt
		}))
	);
	assert.deepEqual(
		result.rows
			.filter(({ horizon }) => horizon === 1)
			.map(({ eventId, entrySession, status }) => [eventId, entrySession, status]),
		candidates.map(([id, , entry]) => [id, entry, 'complete'])
	);
});

test('keeps a publication beyond the as-of cutoff pending without projecting fills', () => {
	const cutoff = '2024-09-17T06:00:00.000001Z';
	const observation = {
		event: japanEvent,
		bars: japanHistory,
		publishedAt: '2024-09-17T06:00:00.000002Z'
	};
	const report = prospective([observation], cutoff);
	assert.equal(report.rows.length, 4);
	for (const row of report.rows) {
		assert.equal(row.status, 'pending');
		assert.equal(row.reason, 'awaiting_publication');
		assert.equal(row.entrySession, null);
		assert.equal(row.exitSession, null);
		assert.equal(row.returnPct, null);
		assert.equal(row.closeToClosePct, null);
	}
	const [known] = prospective([{ ...observation, publishedAt: cutoff }], cutoff).rows;
	assert.equal(known.status, 'pending');
	assert.equal(known.reason, 'awaiting_exit_close');
	assert.equal(known.entrySession, japanCalendar[2].date);
	assert.equal(known.returnPct, null);
});

test('preserves signal-close measurement, trade costs and entry restrictions after delayed publication', () => {
	const delayed: V03BacktestObservation = {
		event: japanEvent,
		publishedAt: '2024-09-17T00:00:00.000001Z',
		bars: [
			...japanHistory,
			{
				...japanHistory[0],
				close: 91,
				high: 91,
				availableAt: '2024-09-16T06:00:00Z',
				revision: '2'
			}
		]
	};
	const [filled] = prospective([delayed]).rows;
	assert.equal(filled.status, 'complete');
	assert.equal(filled.entrySession, japanCalendar[2].date);
	assert.equal(filled.observedAt, '2024-09-13T06:00:00.000000Z');
	assert.ok(Math.abs(filled.closeToClosePct! - ((107 - 90) / 90) * 100) < 1e-10);
	assert.ok(Math.abs(filled.returnPct! - 7) < 1e-10);
	assert.equal(filled.netDirectionalReturnPct, filled.returnPct! - 0.25);

	const [halted] = prospective([
		{ ...delayed, unfillableSessions: { [japanCalendar[2].date]: 'halted' } }
	]).rows;
	assert.equal(halted.status, 'unfilled');
	assert.equal(halted.reason, 'halted');
	assert.equal(halted.closeToClosePct, filled.closeToClosePct);

	const [delisted] = prospective([{ ...delayed, delistedAt: japanCalendar[2].date }]).rows;
	assert.equal(delisted.status, 'censored');
	assert.equal(delisted.reason, 'delisted');
});

test('rejects an invalid explicit publication timestamp', () => {
	assert.throws(
		() => prospective([{ event: japanEvent, bars: japanHistory, publishedAt: '2024-09-17' }]),
		/invalid backtest publication timestamp/i
	);
});

const cohortSettings = { scoreThreshold: 60, costBps: 20, slippageBps: 30 };
const settledOutcome = (overrides: Partial<V03ProspectiveOutcome> = {}): V03ProspectiveOutcome => ({
	sessions: 1,
	status: 'completed',
	directionalReturnPct: 0,
	benchmarkExcessPct: null,
	closeToClosePct: null,
	mfePct: null,
	maePct: null,
	...overrides
});

test('aggregates frozen outcomes with separate coverage and metric denominators', () => {
	const events: V03ProspectiveEvent[] = [
		{
			eventId: 'first',
			score: 80,
			outcomes: [
				settledOutcome({
					directionalReturnPct: 4,
					benchmarkExcessPct: 3,
					closeToClosePct: 8,
					mfePct: 5,
					maePct: -1
				}),
				settledOutcome({
					sessions: 5,
					status: 'unfilled',
					directionalReturnPct: null,
					closeToClosePct: 7
				})
			]
		},
		{
			eventId: 'at-threshold',
			score: 60,
			outcomes: [settledOutcome({ directionalReturnPct: 0.25, closeToClosePct: 1, maePct: -2 })]
		},
		{
			eventId: 'null-score',
			score: null,
			outcomes: [settledOutcome({ benchmarkExcessPct: 0, mfePct: 0, maePct: 0 })]
		},
		{
			eventId: 'below-threshold',
			score: 59,
			outcomes: [settledOutcome({ directionalReturnPct: -1, benchmarkExcessPct: -2, mfePct: 2 })]
		},
		{
			eventId: 'unfilled',
			score: 61,
			outcomes: [
				settledOutcome({ status: 'unfilled', directionalReturnPct: null, closeToClosePct: 2 })
			]
		},
		{
			eventId: 'missing',
			score: 49,
			outcomes: [
				settledOutcome({ status: 'missing', directionalReturnPct: null, closeToClosePct: -1 })
			]
		},
		{
			eventId: 'censored',
			score: null,
			outcomes: [
				settledOutcome({ status: 'censored', directionalReturnPct: null, closeToClosePct: 0 })
			]
		},
		{ eventId: 'pending', score: 100, outcomes: [] }
	];
	const [baseline, scored, reviewed] = summarizeV03ProspectiveCohorts(events, cohortSettings);
	assert.equal(baseline.kind, 'trigger');
	assert.equal(baseline.eventCount, 8);
	assert.deepEqual(baseline.horizons[0], {
		sessions: 1,
		completed: 4,
		pending: 1,
		unfilled: 1,
		missing: 1,
		censored: 1,
		benchmarkCount: 3,
		closeToCloseCount: 5,
		coverage: 0.5,
		meanNetPct: 0.3125,
		medianNetPct: -0.375,
		p25NetPct: -0.75,
		p75NetPct: 0.6875,
		positiveRate: 0.5,
		meanNetBenchmarkExcessPct: -0.5 / 3,
		meanMfePct: 7 / 3,
		meanMaePct: -1,
		meanCloseToClosePct: 2
	});
	assert.equal(scored.kind, 'trigger_score');
	assert.equal(scored.eventCount, 4);
	assert.equal(scored.horizons[0].completed, 2);
	assert.equal(scored.horizons[0].pending, 1);
	assert.equal(scored.horizons[0].positiveRate, 1);
	assert.equal(scored.horizons[0].meanNetPct, 1.625);
	assert.equal(baseline.horizons[1].meanNetPct, null);
	assert.equal(baseline.horizons[1].meanCloseToClosePct, 7);
	assert.equal(baseline.horizons[1].coverage, 0);
	assert.deepEqual(
		baseline.horizons.map(({ sessions }) => sessions),
		[1, 5, 20, 60]
	);
	assert.equal(baseline.horizons[2].pending, 8);
	assert.equal(scored.horizons[3].pending, 4);
	assert.deepEqual(summarizeV03ProspectiveCohorts([...events].reverse(), cohortSettings), [
		baseline,
		scored,
		reviewed
	]);
});

test('adds a nested cohort of score-qualified events with supportive offline reviews', () => {
	const events: V03ProspectiveEvent[] = [
		{
			eventId: 'reviewed',
			score: 60,
			offlineMockReviewSupport: true,
			outcomes: [settledOutcome({ directionalReturnPct: 4, benchmarkExcessPct: 2 })]
		},
		{ eventId: 'reviewed-pending', score: 88, offlineMockReviewSupport: true, outcomes: [] },
		{ eventId: 'below-threshold', score: 59, offlineMockReviewSupport: true, outcomes: [] },
		{ eventId: 'without-score', score: null, offlineMockReviewSupport: true, outcomes: [] },
		{
			eventId: 'no-supportive-review',
			score: 90,
			offlineMockReviewSupport: false,
			outcomes: [settledOutcome({ directionalReturnPct: 25 })]
		}
	];
	const [baseline, scored, reviewed] = summarizeV03ProspectiveCohorts(events, cohortSettings);
	assert.equal(baseline.eventCount, 5);
	assert.equal(scored.eventCount, 3);
	assert.equal(reviewed.kind, 'trigger_score_ai');
	assert.equal(reviewed.eventCount, 2);
	assert.equal(reviewed.horizons[0].pending, 1);
	assert.equal(reviewed.horizons[0].meanNetPct, 3.5);
	assert.equal(reviewed.horizons[0].meanNetBenchmarkExcessPct, 1.5);
	assert.equal(reviewed.horizons[3].pending, 2);
});

test('keeps empty cohorts and metric values distinct from observed zeros', () => {
	const empty = summarizeV03ProspectiveCohorts([], cohortSettings);
	assert.equal(empty.length, 3);
	for (const cohort of empty) {
		assert.equal(cohort.eventCount, 0);
		assert.deepEqual(
			cohort.horizons,
			[1, 5, 20, 60].map((sessions) => ({
				sessions,
				completed: 0,
				pending: 0,
				unfilled: 0,
				missing: 0,
				censored: 0,
				benchmarkCount: 0,
				closeToCloseCount: 0,
				coverage: null,
				meanNetPct: null,
				medianNetPct: null,
				p25NetPct: null,
				p75NetPct: null,
				positiveRate: null,
				meanNetBenchmarkExcessPct: null,
				meanMfePct: null,
				meanMaePct: null,
				meanCloseToClosePct: null
			}))
		);
	}
	const [baseline, scored] = summarizeV03ProspectiveCohorts(
		[{ eventId: 'zero', score: null, outcomes: [settledOutcome({ closeToClosePct: 0 })] }],
		{ ...cohortSettings, costBps: 0, slippageBps: 0 }
	);
	assert.deepEqual(scored, empty[1]);
	assert.equal(baseline.horizons[0].positiveRate, 0);
	assert.equal(baseline.horizons[0].meanCloseToClosePct, 0);
	assert.equal(baseline.horizons[0].closeToCloseCount, 1);
	assert.equal(baseline.horizons[0].meanNetBenchmarkExcessPct, null);
});

test('rejects inconsistent prospective settings, event identities and settled outcomes', () => {
	const event = { eventId: 'settled', score: 60, outcomes: [settledOutcome()] };
	for (const settings of [
		{ ...cohortSettings, costBps: -1 },
		{ ...cohortSettings, slippageBps: 10_000 },
		{ ...cohortSettings, scoreThreshold: NaN },
		{ ...cohortSettings, scoreThreshold: 101 }
	]) {
		assert.throws(() => summarizeV03ProspectiveCohorts([event], settings), /invalid prospective/i);
	}
	assert.throws(
		() => summarizeV03ProspectiveCohorts([event, event], cohortSettings),
		/duplicate.*event/i
	);
	assert.throws(
		() =>
			summarizeV03ProspectiveCohorts(
				[{ ...event, outcomes: [...event.outcomes, ...event.outcomes] }],
				cohortSettings
			),
		/duplicate.*horizon/i
	);
	assert.throws(
		() => summarizeV03ProspectiveCohorts([{ ...event, score: Infinity }], cohortSettings),
		/invalid prospective/i
	);
	for (const invalid of [
		settledOutcome({ sessions: 4 as 1 }),
		settledOutcome({ status: 'pending' as 'completed' }),
		settledOutcome({ directionalReturnPct: null }),
		settledOutcome({ benchmarkExcessPct: Infinity }),
		settledOutcome({ closeToClosePct: NaN }),
		settledOutcome({ status: 'unfilled', directionalReturnPct: 1 }),
		settledOutcome({ status: 'missing', directionalReturnPct: null, benchmarkExcessPct: 2 }),
		settledOutcome({ status: 'censored', directionalReturnPct: null, mfePct: 3 })
	]) {
		assert.throws(
			() => summarizeV03ProspectiveCohorts([{ ...event, outcomes: [invalid] }], cohortSettings),
			/invalid prospective/i
		);
	}
});
