import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../contracts/src/index.ts';
import {
	evaluateV03ProspectiveWalkForward,
	planV03ProspectiveWalkForward,
	type V03ProspectiveHoldoutEvent
} from './v03-outcomes.ts';

const calendar: Session[] = Array.from(
	{ length: 350 },
	(_, index) => new Date(Date.UTC(2025, 0, index + 1))
)
	.filter((day) => day.getUTCDay() !== 0 && day.getUTCDay() !== 6)
	.map((day) => {
		const date = day.toISOString().slice(0, 10);
		return { date, opensAt: `${date}T00:00:00Z`, closesAt: `${date}T06:30:00Z` };
	});
const date = (index: number) => calendar[index].date;
const close = (index: number) => calendar[index].closesAt;
const open = (index: number) => calendar[index].opensAt!;
const planInput = {
	calendar,
	firstSession: date(0),
	lastSession: date(181),
	asOf: close(200),
	decisionBefore: open(182)
};

function outcomeEvent(
	eventId: string,
	index: number,
	sessions: 1 | 60,
	witnessedAt: string
): V03ProspectiveHoldoutEvent {
	const exit = index + sessions;
	return {
		eventId,
		eventDate: date(index),
		observedAt: close(index),
		firstPublishedAt: close(index),
		publicationWitnessedAt: close(index),
		reviewWitnessedAt: null,
		score: 85,
		outcomes: [
			{
				sessions,
				status: 'completed',
				entryDate: date(index + 1),
				exitDate: date(exit),
				dueAt: close(exit),
				evaluatedAt: close(exit),
				witnessedAt,
				directionalReturnPct: 3,
				benchmarkExcessPct: 1,
				closeToClosePct: 5,
				mfePct: 6,
				maePct: -2
			}
		]
	};
}

test('plans overlapping trailing training and nonoverlapping forward JP decision windows', () => {
	const plan = planV03ProspectiveWalkForward(planInput);
	assert.deepEqual(
		plan.windows.map((window) => [
			window.kind,
			window.index,
			window.trainingFrom,
			window.trainingThrough,
			window.embargoFrom,
			window.forwardFrom,
			window.forwardThrough
		]),
		[
			['validation', 1, date(0), date(119), date(120), date(122), date(141)],
			['validation', 2, date(20), date(139), date(140), date(142), date(161)],
			['terminal', 3, date(40), date(159), date(160), date(162), date(181)]
		]
	);
	assert.equal(plan.unusedLeadingSessions, 0);
	assert.equal(
		planV03ProspectiveWalkForward({
			...planInput,
			lastSession: date(182),
			decisionBefore: open(183)
		}).unusedLeadingSessions,
		1
	);
	assert.throws(
		() => planV03ProspectiveWalkForward({ ...planInput, firstSession: date(1) }),
		/two validation/
	);
});

test('training excludes an exact-boundary witness while a later 60-session label counts only in forward performance', () => {
	const plan = planV03ProspectiveWalkForward(planInput);
	const events = [
		outcomeEvent('before-embargo', 100, 1, plan.windows[0].trainingLabelsAsOf),
		outcomeEvent('at-embargo', 101, 1, open(120)),
		{ ...outcomeEvent('long-validation', 122, 60, close(200)), reviewWitnessedAt: close(122) },
		outcomeEvent('terminal', 163, 1, close(164))
	];
	const input = { ...planInput, events, scoreThreshold: 60, costBps: 0, slippageBps: 0 };
	const report = evaluateV03ProspectiveWalkForward(input, plan);
	const [first, second, terminal] = report.folds;
	const firstTraining = first.training[0].horizons[0];
	assert.deepEqual(
		[firstTraining.completed, firstTraining.unverified, firstTraining.pending],
		[1, 1, 1]
	);
	assert.equal(first.forward[0].horizons[3].completed, 1);
	assert.equal(second.training[2].horizons[3].purged, 1);
	assert.equal(second.training[2].horizons[3].completed, 0);
	assert.equal(report.validation[0].horizons[3].completed, 1);
	assert.equal(report.validation[0].eventCount, 1);
	assert.equal(terminal.forward[0].eventCount, 1);

	const earlier = { ...input, asOf: `${date(200)}T06:29:59.999999Z` };
	const delayed = evaluateV03ProspectiveWalkForward(
		earlier,
		planV03ProspectiveWalkForward(earlier)
	);
	assert.equal(delayed.validation[0].horizons[3].completed, 0);
	assert.throws(() => evaluateV03ProspectiveWalkForward(earlier, plan), /plan/);
});
