import assert from 'node:assert/strict';
import test from 'node:test';
import {
	topixSchedule,
	topixWindows
} from '../../apps/web/src/lib/server/market-topix-readiness.ts';

test('benchmark calendar is exact and moves only when the exchange publication buffer has elapsed', () => {
	const before = topixSchedule(Date.parse('2026-12-07T07:59:59.999Z'));
	const after = topixSchedule(Date.parse('2026-12-07T08:00:00.000Z'));
	assert.ok(before && after);
	assert.equal(before.anchor, '2026-12-04');
	assert.equal(after.anchor, '2026-12-07');
	assert.equal(after.dates.length, 301);
	assert.equal(after.windows.at(-1)?.notBefore, '2026-12-07T08:00:00.000Z');
	assert.deepEqual(after.dates.slice(0, -1), before.dates.slice(1));
});

test('only missing dates need provider requests and already saved months can be compacted separately', () => {
	const dates = ['2026-10-28', '2026-10-29', '2026-10-30', '2026-11-02', '2026-11-04'];
	assert.deepEqual(topixWindows(dates, new Set(['2026-10-29', '2026-11-02', '2026-11-04'])), [
		{ from: '2026-10-28', to: '2026-10-30', sessionDates: ['2026-10-28', '2026-10-30'] },
		{
			from: '2026-11-02',
			to: '2026-11-04',
			sessionDates: ['2026-11-02', '2026-11-04'],
			verifyOnly: true
		}
	]);
});
