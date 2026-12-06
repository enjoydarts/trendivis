import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { normalizeJapaneseSplitHistory } from './split-adjustment.ts';

const instrument: Instrument = {
	id: 'jquants:7203',
	provider: 'jquants',
	symbol: '7203',
	name: 'Stock',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};

const before: Bar = {
	session: '2025-04-01',
	availableAt: '2025-04-01T06:40:00Z',
	basis: 'raw',
	revision: 'original',
	open: 100,
	high: 120,
	low: 90,
	close: 110,
	volume: 1000,
	adjustedClose: 1,
	adjustment: { factor: 1, kind: 'none' }
};

const split: Bar = {
	...before,
	session: '2025-04-02',
	availableAt: '2025-04-02T06:40:00.123456Z',
	revision: 'split',
	open: 50,
	high: 60,
	low: 45,
	close: 55,
	volume: 2000,
	adjustment: { factor: 0.5, kind: 'split' }
};

const reverse: Bar = {
	...before,
	session: '2025-04-03',
	availableAt: '2025-04-03T06:40:00Z',
	revision: 'reverse',
	adjustment: { factor: 4, kind: 'reverse_split' }
};

test('certified no-action rows preserve raw OHLCV and ignore vendor adjusted close', () => {
	const rows = normalizeJapaneseSplitHistory(instrument, [before]);
	assert.ok(rows);
	const [bar] = rows;
	assert.equal(bar.adjustment_policy, 'split_adjusted');
	assert.deepEqual([bar.open, bar.high, bar.low, bar.close, bar.volume], [100, 120, 90, 110, 1000]);
	assert.equal(bar.available_at, before.availableAt);
	assert.ok(bar.quality_flags.includes('verified_price_adjustment'));
	assert.equal(
		normalizeJapaneseSplitHistory(instrument, [{ ...before, volume: 0 }])?.[0]?.volume,
		0
	);
});

test('forward and reverse splits adjust only earlier OHLCV while retaining raw values', () => {
	const rows = normalizeJapaneseSplitHistory(instrument, [before, split, reverse]);
	assert.ok(rows);
	assert.deepEqual(
		rows.map((bar) => [bar.open, bar.high, bar.low, bar.close, bar.volume]),
		[
			[200, 240, 180, 220, 500],
			[200, 240, 180, 220, 500],
			[100, 120, 90, 110, 1000]
		]
	);
	assert.deepEqual(
		rows.map((bar) => [bar.open_raw, bar.high_raw, bar.low_raw, bar.close_raw, bar.volume_raw]),
		[
			[100, 120, 90, 110, 1000],
			[50, 60, 45, 55, 2000],
			[100, 120, 90, 110, 1000]
		]
	);
});

test('a later split changes earlier revisions only once its metadata can be used', () => {
	const asOfPrior = normalizeJapaneseSplitHistory(instrument, [before]);
	const asOfSplit = normalizeJapaneseSplitHistory(instrument, [before, split]);
	assert.ok(asOfPrior && asOfSplit);
	assert.equal(asOfPrior[0].close, 110);
	assert.equal(asOfPrior[0].available_at, before.availableAt);
	assert.equal(asOfSplit[0].close, 55);
	assert.equal(asOfSplit[0].available_at, split.availableAt);
	assert.notEqual(asOfPrior[0].revision, asOfSplit[0].revision);
	const correctedSplit = { ...split, adjustment: { factor: 0.25, kind: 'split' } } as const;
	assert.notEqual(
		asOfSplit[0].revision,
		normalizeJapaneseSplitHistory(instrument, [before, correctedSplit])?.[0]?.revision
	);
	assert.deepEqual(normalizeJapaneseSplitHistory(instrument, [before]), asOfPrior);
	assert.equal(
		normalizeJapaneseSplitHistory(instrument, [
			{ ...before, availableAt: '2025-04-02T06:40:00.123455+00:00' },
			split
		])?.[0]?.available_at,
		split.availableAt
	);
});

test('missing, unknown, unsupported or inconsistent actions fail closed', () => {
	for (const adjustment of [
		undefined,
		{ factor: 1, kind: 'unknown' },
		{ factor: 0.8, kind: 'rights_issue' },
		{ factor: 0.5, kind: 'none' },
		{ factor: 1, kind: 'split' },
		{ factor: 0.5, kind: 'reverse_split' },
		{ factor: 0, kind: 'split' },
		{ factor: Infinity, kind: 'reverse_split' }
	] as const) {
		assert.equal(
			normalizeJapaneseSplitHistory(instrument, [before, { ...split, adjustment }]),
			null
		);
	}
});

test('split normalization rejects unsuitable source, order, prices and raw volume', () => {
	assert.equal(
		normalizeJapaneseSplitHistory({ ...instrument, provider: 'fixture-jp' }, [before]),
		null
	);
	assert.equal(normalizeJapaneseSplitHistory(instrument, [split, before]), null);
	assert.equal(normalizeJapaneseSplitHistory(instrument, [before, before]), null);
	for (const bar of [
		{ ...before, basis: 'split_adjusted' as const },
		{ ...before, volumeBasis: 'split_adjusted' as const },
		{ ...before, volume: NaN },
		{ ...before, volume: -1 },
		{ ...before, volume: null },
		{ ...before, high: 95 }
	]) {
		assert.equal(normalizeJapaneseSplitHistory(instrument, [bar]), null);
	}
	assert.equal(
		normalizeJapaneseSplitHistory(instrument, [
			before,
			{ ...reverse, adjustment: { kind: 'reverse_split', factor: Number.MAX_VALUE } }
		]),
		null
	);
});
