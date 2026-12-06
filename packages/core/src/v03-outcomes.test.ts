import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Session, SignalEvent } from '../../contracts/src/index.ts';
import { evaluateV03Backtest, type V03BacktestObservation } from './v03-outcomes.ts';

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
