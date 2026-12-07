import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Session } from '../../contracts/src/index.ts';
import {
	evaluateV03Holdout,
	V03_HOLDOUT_VERSION,
	type V03BacktestInput,
	type V03BacktestObservation,
	type V03HoldoutSettings
} from './v03-outcomes.ts';

const dates = ['03', '05', '08', '09', '10', '11', '12', '15', '16', '17', '18', '19', '22'].map(
	(day) => `2024-07-${day}`
);
const calendar: Session[] = dates.map((date) => ({
	date,
	opensAt: `${date}T13:30:00Z`,
	closesAt: `${date}T20:00:00Z`
}));
const bars = calendar.map(({ date, closesAt }): Bar => ({
	session: date,
	open: 100,
	high: 115,
	low: 95,
	close: 110,
	availableAt: closesAt,
	volume: 100,
	adjustedClose: null,
	basis: 'split_adjusted',
	revision: 'base'
}));
const settings: V03HoldoutSettings = {
	firstSession: dates[0],
	validationFrom: dates[5],
	testFrom: dates[9],
	lastSession: dates[12],
	embargoSessions: 1
};

function event(id: string, index: number, score: number | null = 85): V03BacktestObservation {
	return {
		event: {
			event_id: id,
			instrument_id: 'US:HOL',
			strategy_id: 'breakout_20',
			strategy_version: 'v-test',
			engine_version: 'v-test',
			data_revision: 'v-test',
			event_date: dates[index],
			observed_date: dates[index],
			observed_at: calendar[index].closesAt,
			direction: 'bull',
			score,
			quality_flags: [],
			evidence_ids: []
		},
		bars
	};
}

function run(
	observations: V03BacktestObservation[],
	split = settings,
	extra: Partial<V03BacktestInput> = {}
) {
	return evaluateV03Holdout(
		{
			asOf: calendar[12].closesAt,
			calendar,
			benchmark: [],
			observations,
			costBps: 20,
			slippageBps: 30,
			scoreThreshold: 60,
			...extra
		},
		split
	);
}

test('assigns by effective decision at the actual open and purges overlapping horizons separately', () => {
	const early = event('early', 0);
	const late = { ...event('late', 0, 50), publishedAt: `${dates[5]}T13:30:00.000000Z` };
	const embargo = { ...event('gap', 1), publishedAt: `${dates[5]}T13:29:59.999999Z` };
	const old = {
		...event('old', 0),
		event: { ...early.event, event_id: 'old', observed_at: `${dates[0]}T13:29:59.999999Z` }
	};
	const afterLastClose = {
		...event('later-than-last', 10),
		publishedAt: `${dates[12]}T20:00:00.000001Z`
	};
	const report = run([afterLastClose, embargo, old, late, early]);
	assert.equal(report.version, V03_HOLDOUT_VERSION);
	assert.deepEqual(
		report.folds.map(({ kind, observationCount }) => [kind, observationCount]),
		[
			['train', 1],
			['validation', 1],
			['test', 0]
		]
	);
	assert.deepEqual(report.embargoes, [
		{ before: 'validation', fromSession: dates[4], toSession: dates[4], observationCount: 1 },
		{ before: 'test', fromSession: dates[8], toSession: dates[8], observationCount: 0 }
	]);
	assert.equal(report.folds[0].labelAsOf, `${dates[4]}T13:29:59.999999Z`);
	const [train, validation] = report.folds;
	const [dayOne, dayFive, dayTwenty] = train.cohorts[0].horizons;
	assert.deepEqual([dayOne.decisionCount, dayOne.total, dayOne.purged, dayOne.count], [1, 1, 0, 1]);
	assert.deepEqual(
		[dayFive.decisionCount, dayFive.total, dayFive.purged, dayFive.count],
		[1, 0, 1, 0]
	);
	assert.deepEqual(
		[dayTwenty.decisionCount, dayTwenty.total, dayTwenty.purged, dayTwenty.pending],
		[1, 1, 0, 1]
	);
	assert.equal(dayOne.meanPct, 9.5);
	assert.equal(dayOne.meanMaePct, -5);
	assert.equal(dayOne.meanMfePct, 15);
	assert.equal(validation.cohorts[1].observationCount, 0);
	assert.deepEqual(run([early, late, old, embargo, afterLastClose]), report);
});

test('accepts a label revision one microsecond before the embargo and excludes one exactly at it', () => {
	const first = event('first', 0);
	const original = bars[1];
	const prior = {
		...original,
		close: 111,
		availableAt: `${dates[4]}T13:29:59.999999Z`,
		revision: 'prior'
	};
	const boundary = {
		...original,
		close: 114,
		availableAt: `${dates[4]}T13:30:00Z`,
		revision: 'boundary'
	};
	const [known] = run([{ ...first, bars: [...bars, boundary, prior] }]).folds[0].cohorts[0]
		.horizons;
	assert.equal(known.meanPct, 10.5);
	const [unknown] = run([
		{ ...first, bars: bars.map((bar) => (bar === original ? boundary : bar)) }
	]).folds[0].cohorts[0].horizons;
	assert.equal(unknown.count, 0);
	assert.equal(unknown.unfilled, 1);
});

test('preserves next-open restrictions, pending labels and zero-sample summaries', () => {
	const blocked = event('blocked', 9, null);
	const pending = event('pending', 12, 55);
	const atOldOpen = {
		...event('missed-open', 10),
		publishedAt: calendar[11].opensAt
	};
	const result = run([
		{
			...blocked,
			bars: bars.map((bar) => (bar.session === dates[10] ? { ...bar, volume: 0 } : bar))
		},
		pending,
		atOldOpen
	]);
	const [trigger, score] = result.folds[2].cohorts;
	assert.equal(trigger.observationCount, 3);
	assert.equal(score.observationCount, 1);
	assert.equal(trigger.horizons[0].unfilled, 1);
	assert.equal(trigger.horizons[0].pending, 1);
	assert.equal(trigger.horizons[0].count, 1);
	assert.equal(trigger.horizons[0].meanPct, 9.5);
	assert.equal(result.folds[0].cohorts[0].horizons[0].coverage, null);
});

test('rejects incoherent settings and untrustworthy input timing', () => {
	for (const split of [
		{ ...settings, validationFrom: '2024-07-04' },
		{ ...settings, testFrom: settings.validationFrom },
		{ ...settings, embargoSessions: -1 },
		{ ...settings, embargoSessions: 0.5 },
		{ ...settings, embargoSessions: 4 }
	])
		assert.throws(() => run([], split), /holdout/i);
	assert.throws(() => run([], settings, { asOf: calendar[11].closesAt }), /holdout/i);
	assert.throws(
		() =>
			run([], settings, {
				calendar: calendar.map((day, index) => (index === 4 ? { ...day, opensAt: undefined } : day))
			}),
		/holdout/i
	);
	assert.throws(() => run([event('duplicate', 1), event('duplicate', 9)]), /duplicate/i);
	assert.throws(
		() => run([{ ...event('bad-time', 1), publishedAt: '2024-07-05' }]),
		/publication/i
	);
	assert.deepEqual(run([], { ...settings, embargoSessions: 0 }).embargoes, []);
});

test('settles test labels after the inclusive final decision close without admitting later decisions', () => {
	const date = '2024-07-23';
	const nextDay = {
		date,
		opensAt: `${date}T13:30:00Z`,
		closesAt: `${date}T20:00:00Z`
	};
	const final = event('last-accepted', 12);
	const arrivesLate = {
		...event('outside-period', 11),
		publishedAt: `${dates[12]}T20:00:00.000001Z`
	};
	const result = run(
		[
			{ ...final, bars: [...bars, { ...bars[12], session: date, availableAt: nextDay.closesAt }] },
			arrivesLate
		],
		settings,
		{ calendar: [...calendar, nextDay], asOf: nextDay.closesAt }
	);
	assert.equal(result.folds[2].observationCount, 1);
	assert.equal(result.folds[2].labelAsOf, nextDay.closesAt);
	assert.equal(result.folds[2].cohorts[0].horizons[0].meanPct, 9.5);
});
