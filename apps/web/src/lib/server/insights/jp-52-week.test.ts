import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { buildJp52WeekInput, buildJp52WeekInputs } from './jp-52-week.ts';

const instrument: Instrument = {
	id: 'jquants:12340',
	provider: 'jquants',
	symbol: '12340',
	name: 'Example',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock',
	jquants: { prodCat: '011', marketCode: '0111' }
};
const expected = exchangeSessions('JP', '2025-12-15', '2026-12-14')!.map(({ date }) => date);
const session = expected.at(-1)!;
const cutoff = '2026-12-15T00:00:00.000Z';

function bar(date: string, index: number): Bar {
	const close = 100 + index;
	return {
		session: date,
		open: close,
		high: close + (index === 80 ? 40 : 1),
		low: close - 1,
		close,
		volume: 100,
		adjustedClose: null,
		adjustment: { factor: 1, kind: 'none' },
		availableAt: '2026-12-14T08:00:00.000Z',
		basis: 'raw',
		revision: `r-${date}`
	};
}

test('JP 52-week high uses split-verified closes and returns recent normalized volume', () => {
	const bars = expected.map(bar);
	const value = buildJp52WeekInput(instrument, bars, expected, session, cutoff);
	assert.equal(value?.high52Week, 100 + expected.length - 1);
	assert.equal(value?.recentVolumes.length, 30);
});

test('missing sessions, post-cutoff data, or unverifiable split factors produce no metric', () => {
	const bars = expected.map(bar);
	assert.equal(
		buildJp52WeekInput(instrument, bars.slice(1), expected, session, cutoff)?.high52Week,
		null
	);
	assert.notEqual(
		buildJp52WeekInput(instrument, bars.slice(1), expected, session, cutoff)?.recentVolumes[0],
		null
	);
	assert.equal(
		buildJp52WeekInput(
			instrument,
			[...bars.slice(0, -1), { ...bars.at(-1)!, availableAt: '2026-12-16T00:00:00.000Z' }],
			expected,
			session,
			cutoff
		),
		null
	);
	assert.equal(
		buildJp52WeekInput(
			instrument,
			[...bars.slice(0, -1), { ...bars.at(-1)!, adjustment: { factor: 1, kind: 'unknown' } }],
			expected,
			session,
			cutoff
		)?.high52Week,
		null
	);
});

test('batch calculation returns only valid instrument IDs', () => {
	const values = buildJp52WeekInputs(
		[instrument],
		new Map([[instrument.id, expected.map(bar)]]),
		expected,
		session,
		cutoff
	);
	assert.deepEqual([...values.keys()], [instrument.id]);
});
