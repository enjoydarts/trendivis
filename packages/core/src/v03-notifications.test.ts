import assert from 'node:assert/strict';
import test from 'node:test';
import type { SignalEvent } from '../../contracts/src/index.ts';
import { previewV03Notifications } from './v03-notifications.ts';

const sessions = [
	'2026-04-24',
	'2026-04-27',
	'2026-04-28',
	'2026-04-30',
	'2026-05-01',
	'2026-05-07',
	'2026-05-08'
];

function event(event_id: string, index: number, changes: Partial<SignalEvent> = {}): SignalEvent {
	return {
		event_id,
		instrument_id: '012A',
		strategy_id: 'breakout_20',
		strategy_version: 'v1-proposed',
		engine_version: 'fixture',
		data_revision: 'revision-a',
		event_date: sessions[index],
		observed_date: sessions[index],
		observed_at: `${sessions[index]}T07:00:00.000001Z`,
		direction: 'bull',
		score: 90,
		quality_flags: [],
		evidence_ids: [],
		...changes
	};
}

function preview(index: number, events: SignalEvent[], cooldownSessions?: number) {
	return previewV03Notifications({
		events,
		sessions,
		session: sessions[index],
		asOf: `${sessions[index]}T07:00:00.000009Z`,
		cooldownSessions
	}).map((row) => [row.event_id, row.status, row.reason, row.previous_event_id]);
}

test('counts scheduled sessions across holidays and keeps an unsent recurrence from extending cooldown', () => {
	const events = [event('first', 0), event('second', 2), event('fourth', 4), event('fifth', 5)];
	assert.deepEqual(preview(0, events), [['first', 'ready', null, null]]);
	assert.deepEqual(preview(2, events), [['second', 'suppressed', 'cooldown', 'first']]);
	assert.deepEqual(preview(4, events), [['fourth', 'suppressed', 'cooldown', 'first']]);
	assert.deepEqual(preview(5, events), [['fifth', 'ready', null, null]]);
	assert.deepEqual(preview(2, events, 2), [['second', 'ready', null, null]]);
});

test('treats a different instrument, strategy, or direction as an independent preview', () => {
	const events = [
		event('original', 0),
		event('same', 1),
		event('opposite', 1, { direction: 'bear' }),
		event('other-strategy', 1, { strategy_id: 'trend_follow' }),
		event('other-instrument', 1, { instrument_id: '0100' })
	];
	assert.deepEqual(preview(1, events), [
		['opposite', 'ready', null, null],
		['other-instrument', 'ready', null, null],
		['other-strategy', 'ready', null, null],
		['same', 'suppressed', 'cooldown', 'original']
	]);
});

test('coalesces retries and suppresses an event already observed in an earlier session', () => {
	const original = event('stable', 0);
	const corrected = event('stable', 0, { data_revision: 'revision-b' });
	const replayed = event('stable', 6, { event_date: original.event_date });
	assert.deepEqual(preview(0, [corrected, original, replayed]), [['stable', 'ready', null, null]]);
	assert.deepEqual(preview(6, [corrected, original, replayed]), [
		['stable', 'suppressed', 'duplicate', 'stable']
	]);
});

test('uses actual observation time for reversed pivots and ignores unavailable observations', () => {
	const priorPivot = event('confirmed', 3, { event_date: sessions[0], strategy_id: 'reversal' });
	const tooLate = event('after-cutoff', 4, {
		strategy_id: 'reversal',
		observed_at: `${sessions[4]}T07:00:00.000010Z`
	});
	const next = event('next', 4, { strategy_id: 'reversal' });
	const future = event('next-session', 5, { strategy_id: 'reversal' });
	const absent = event('unknown-time', 4, { observed_at: undefined });
	assert.deepEqual(preview(3, [tooLate, next, priorPivot, absent, future]), [
		['confirmed', 'ready', null, null]
	]);
	assert.deepEqual(preview(4, [tooLate, next, priorPivot, absent, future]), [
		['next', 'suppressed', 'cooldown', 'confirmed']
	]);
	assert.deepEqual(preview(4, [priorPivot, next]), preview(4, [future, next, priorPivot]));
});

test('requires a complete ordered calendar basis and a positive whole-session cooldown', () => {
	const input = {
		events: [],
		sessions,
		session: sessions[0],
		asOf: `${sessions[0]}T07:00:00Z`
	};
	assert.throws(
		() => previewV03Notifications({ ...input, sessions: [sessions[1], sessions[0]] }),
		/calendar/i
	);
	assert.throws(() => previewV03Notifications({ ...input, session: '2026-04-25' }), /calendar/i);
	assert.throws(() => previewV03Notifications({ ...input, cooldownSessions: 1.5 }), /cooldown/i);
});
