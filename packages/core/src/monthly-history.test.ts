import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bar, Session } from '../../contracts/src/index.ts';
import { monthlyHistory } from './monthly-history.ts';

const session = (
	date: string,
	boundaries: Pick<Session, 'monthStart' | 'monthEnd'> = {}
): Session => ({
	date,
	closesAt: `${date}T06:30:00.000Z`,
	...boundaries
});
const bar = (date: string, values: Partial<Bar> = {}): Bar => ({
	session: date,
	open: 100,
	high: 110,
	low: 90,
	close: 105,
	volume: 10,
	adjustedClose: 105,
	availableAt: `${date}T07:00:00.000Z`,
	basis: 'raw',
	revision: 'first',
	...values
});
const barMap = (...bars: Bar[]) => new Map(bars.map((item) => [item.session, item]));

test('aggregates a holiday-shortened month from its scheduled sessions', () => {
	const opening = session('2026-12-02', { monthStart: true });
	const middle = session('2026-12-15');
	const closing = session('2026-12-30', { monthEnd: true });
	const bars = barMap(
		bar(opening.date, { open: 99, low: 98, availableAt: '2027-01-04T06:00:00.000Z' }),
		bar(middle.date, { high: 120, low: 80, volume: 0 }),
		bar(closing.date, { high: 112, low: 100, close: 109, adjustedClose: 108, revision: 'final' }),
		bar('2026-12-31', { high: 900, low: 1, volume: 1000 })
	);
	assert.deepEqual(monthlyHistory(bars, [opening, middle, closing]), [
		bar(closing.date, {
			open: 99,
			high: 120,
			low: 80,
			close: 109,
			volume: 20,
			adjustedClose: 108,
			availableAt: '2027-01-04T06:00:00.000Z',
			revision: 'final'
		})
	]);
});

test('retains a month between two neighboring months while suppressing slice edges', () => {
	const dates = ['2026-03-30', '2026-04-02', '2026-04-29', '2026-05-08'];
	const bars = barMap(...dates.map((date) => bar(date)));
	assert.deepEqual(
		monthlyHistory(
			bars,
			dates.map((date) => session(date))
		),
		[null, bar('2026-04-29', { volume: 20 }), null]
	);
});

test('requires each scheduled bar in a complete month', () => {
	const opening = session('2026-12-02', { monthStart: true });
	const closing = session('2026-12-30', { monthEnd: true });
	assert.deepEqual(
		monthlyHistory(barMap(bar(opening.date), bar(closing.date)), [
			opening,
			session('2026-12-15'),
			closing
		]),
		[null]
	);
});

test('requires both boundaries to be known for a single-month slice', () => {
	const opening = session('2026-01-05', { monthStart: true });
	const closing = session('2026-01-30', { monthEnd: true });
	const bars = barMap(bar(opening.date), bar(closing.date));
	assert.deepEqual(monthlyHistory(bars, [opening, session(closing.date)]), [null]);
	assert.deepEqual(monthlyHistory(bars, [session(opening.date), closing]), [null]);
});

test('rejects a price basis change or split within a complete month', () => {
	const opening = session('2026-12-02', { monthStart: true });
	const closing = session('2026-12-30', { monthEnd: true });
	for (const values of [
		{ basis: 'split_adjusted' },
		{ adjustedClose: 52.5 },
		{ open: 50 }
	] satisfies Partial<Bar>[]) {
		assert.deepEqual(
			monthlyHistory(barMap(bar(opening.date), bar(closing.date, values)), [opening, closing]),
			[null]
		);
	}
});

test('retains null volume and uses the scheduled close when observations precede it', () => {
	const opening = session('2026-12-02', { monthStart: true });
	const closing = session('2026-12-30', { monthEnd: true });
	const bars = barMap(
		bar(opening.date, { volume: null }),
		bar(closing.date, { availableAt: '2026-12-30T06:29:00.000Z' })
	);
	assert.deepEqual(monthlyHistory(bars, [opening, closing]), [
		bar(closing.date, { volume: null, availableAt: '2026-12-30T06:30:00.000Z' })
	]);
});
