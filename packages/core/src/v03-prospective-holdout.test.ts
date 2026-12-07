import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../contracts/src/index.ts';
import {
	evaluateV03ProspectiveHoldout,
	V03_PROSPECTIVE_HOLDOUT_VERSION,
	type V03HoldoutSettings,
	type V03ProspectiveHoldoutEvent
} from './v03-outcomes.ts';

const dates = [
	'03',
	'05',
	'08',
	'09',
	'10',
	'11',
	'12',
	'15',
	'16',
	'17',
	'18',
	'19',
	'22',
	'23'
].map((day) => `2024-07-${day}`);
const calendar: Session[] = dates.map((date) => ({
	date,
	opensAt: `${date}T13:30:00Z`,
	closesAt: `${date}T20:00:00Z`
}));
const settings: V03HoldoutSettings = {
	firstSession: dates[0],
	validationFrom: dates[5],
	testFrom: dates[9],
	lastSession: dates[12],
	embargoSessions: 1
};
const open = (index: number) => calendar[index].opensAt!;
const close = (index: number) => calendar[index].closesAt;
const beforeOpen = (index: number) => `${dates[index]}T13:29:59.999999Z`;
type Receipt = V03ProspectiveHoldoutEvent['outcomes'][number];

function event(
	id: string,
	index: number,
	extra: Partial<V03ProspectiveHoldoutEvent> = {}
): V03ProspectiveHoldoutEvent {
	return {
		eventId: id,
		eventDate: dates[index],
		score: 85,
		observedAt: close(index),
		firstPublishedAt: close(index),
		publicationWitnessedAt: close(index),
		reviewWitnessedAt: null,
		outcomes: [],
		...extra
	};
}

function receipt(extra: Partial<Receipt> = {}): Receipt {
	return {
		sessions: 1,
		status: 'completed',
		entryDate: dates[1],
		exitDate: dates[1],
		dueAt: close(2),
		evaluatedAt: close(2),
		witnessedAt: close(2),
		directionalReturnPct: 1,
		benchmarkExcessPct: 0.8,
		closeToClosePct: -1,
		mfePct: 3,
		maePct: -0.5,
		...extra
	};
}

function run(events: V03ProspectiveHoldoutEvent[], decisionBefore = open(13)) {
	return evaluateV03ProspectiveHoldout(
		{
			calendar,
			asOf: close(13),
			decisionBefore,
			events,
			scoreThreshold: 60,
			costBps: 20,
			slippageBps: 30
		},
		settings
	);
}

test('uses conservative publication clocks, classifies boundary evidence, and admits final post-close decisions', () => {
	const finalBoundary = beforeOpen(13);
	const result = run(
		[
			event('gap', 1, { firstPublishedAt: close(4), publicationWitnessedAt: beforeOpen(5) }),
			event('entry-exact', 1, { firstPublishedAt: close(2), publicationWitnessedAt: open(3) }),
			event('missing-pub', 1, { publicationWitnessedAt: null }),
			event('missing-observed', 1, { observedAt: null }),
			event('legacy-late', 1, { firstPublishedAt: close(2), publicationWitnessedAt: close(1) }),
			event('end-without-entry', 12, {
				observedAt: open(13),
				firstPublishedAt: open(13),
				publicationWitnessedAt: open(13)
			}),
			event('end-after-close', 12, {
				firstPublishedAt: `${dates[12]}T21:00:00Z`,
				publicationWitnessedAt: `${dates[12]}T22:00:00Z`
			}),
			event('outside', 12, { publicationWitnessedAt: finalBoundary }),
			event('observed-after-publication', 0, {
				observedAt: close(1),
				outcomes: [
					receipt({
						entryDate: dates[2],
						exitDate: dates[2],
						dueAt: close(3),
						evaluatedAt: close(3),
						witnessedAt: close(3)
					})
				]
			})
		],
		finalBoundary
	);
	assert.equal(result.version, V03_PROSPECTIVE_HOLDOUT_VERSION);
	assert.deepEqual(result.evidence, {
		sourceEvents: 9,
		verified: 3,
		unverifiedPublication: 3,
		unverifiedEntry: 2,
		outsideWindow: 1
	});
	assert.equal(result.folds[2].observationCount, 1);
	assert.equal(result.embargoes[0].observationCount, 1);
	assert.equal(result.folds[0].observationCount, 1);
	assert.equal(result.folds[0].cohorts[0].horizons[0].completed, 1);
});

test('purges a known overlapping horizon and treats missing or unwitnessed labels as pending', () => {
	const timely = event('timely', 0, {
		reviewWitnessedAt: beforeOpen(1),
		outcomes: [receipt({ witnessedAt: beforeOpen(4) })]
	});
	const noWitness = event('no-witness', 0, { outcomes: [receipt({ witnessedAt: null })] });
	const lateWitness = event('late-witness', 0, { outcomes: [receipt({ witnessedAt: open(4) })] });
	const lateEvaluation = event('late-evaluation', 0, {
		outcomes: [receipt({ evaluatedAt: open(4), witnessedAt: open(4) })]
	});
	const unfilled = event('unfilled', 0, {
		score: 40,
		reviewWitnessedAt: beforeOpen(1),
		outcomes: [
			receipt({
				status: 'unfilled',
				directionalReturnPct: null,
				benchmarkExcessPct: null,
				maePct: null,
				mfePct: null
			})
		]
	});
	const reviewAtEntry = event('review-at-entry', 0, { reviewWitnessedAt: open(1) });
	const result = run([timely, noWitness, lateWitness, lateEvaluation, unfilled, reviewAtEntry]);
	const [baseline, score, review] = result.folds[0].cohorts;
	const [h1, h5, h20] = baseline.horizons;
	assert.deepEqual([baseline.eventCount, score.eventCount, review.eventCount], [6, 5, 1]);
	assert.deepEqual(
		[h1.completed, h1.pending, h1.unverified, h1.unfilled, h1.purged],
		[1, 4, 2, 1, 0]
	);
	assert.equal(h1.meanNetPct, 0.5);
	assert.ok(Math.abs(h1.meanNetBenchmarkExcessPct! - 0.3) < 1e-12);
	assert.equal(h1.positiveRate, 1);
	assert.equal(h1.meanMfePct, 3);
	assert.deepEqual([h5.decisionCount, h5.purged, h5.pending, h5.coverage], [6, 6, 0, null]);
	assert.deepEqual([h20.purged, h20.pending], [0, 6]);
	assert.deepEqual(
		run([reviewAtEntry, unfilled, lateEvaluation, lateWitness, noWitness, timely]),
		result
	);
});

test('rejects contradictory saved plans, outcome clocks and decision bounds', () => {
	for (const row of [
		receipt({ entryDate: dates[2] }),
		receipt({ entryDate: null, exitDate: null }),
		receipt({ exitDate: dates[2] }),
		receipt({ dueAt: beforeOpen(1) }),
		receipt({ evaluatedAt: close(1) }),
		receipt({ witnessedAt: close(1) })
	])
		assert.throws(() => run([event('invalid', 0, { outcomes: [row] })]), /prospective|holdout/i);
	assert.throws(() => run([], close(12)), /holdout/i);
	assert.throws(() => run([], `${dates[13]}T13:30:00.000001Z`), /holdout/i);
});

test('includes publication at the parent cutoff and rejects evidence one microsecond later', () => {
	const asOf = `${dates[12]}T22:00:00.000000Z`;
	const report = evaluateV03ProspectiveHoldout(
		{
			calendar,
			asOf,
			decisionBefore: open(13),
			events: [
				event('last-known', 12, { publicationWitnessedAt: asOf }),
				event('future-witness', 12, { publicationWitnessedAt: `${dates[12]}T22:00:00.000001Z` })
			],
			scoreThreshold: 60,
			costBps: 0,
			slippageBps: 0
		},
		settings
	);
	assert.equal(report.evidence.verified, 1);
	assert.equal(report.evidence.unverifiedPublication, 1);
	assert.equal(report.folds[2].observationCount, 1);
	assert.equal(report.folds[2].cohorts[0].horizons[0].pending, 1);
});
