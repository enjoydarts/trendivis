import assert from 'node:assert/strict';
import test from 'node:test';
import { usLiveSlot } from './us-live-schedule.ts';

function slots(date: string) {
	const midnight = Date.parse(`${date}T00:00:00Z`);
	return Array.from({ length: 96 }, (_, index) => usLiveSlot(midnight + index * 900_000)).filter(
		(slot) => slot?.session === date
	);
}

test('polls 26 times on a regular US session with the first quote after opening', () => {
	const result = slots('2026-12-14');
	assert.equal(result.length, 26);
	assert.equal(result[0]?.slot, Date.parse('2026-12-14T14:45:00Z'));
	assert.equal(result.at(-1)?.slot, Date.parse('2026-12-14T21:00:00Z'));
	assert.equal(slots('2026-07-06')[0]?.slot, Date.parse('2026-07-06T13:45:00Z'));
});

test('observes US market closures, weekends and shortened sessions', () => {
	const shortened = slots('2026-12-24');
	assert.equal(shortened.length, 14);
	assert.equal(shortened.at(-1)?.slot, Date.parse('2026-12-24T18:00:00Z'));
	assert.equal(slots('2026-12-25').length, 0);
	assert.equal(slots('2026-12-26').length, 0);
});
