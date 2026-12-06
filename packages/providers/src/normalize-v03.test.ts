import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Instrument, NormalizedBar } from '@trendivis/contracts';
import {
	createJpFixtureProvider,
	createUsFixtureProvider,
	normalizeV03Bars,
	validateNormalizedBars
} from './index.ts';

const jp: Instrument = {
	id: 'instrument-1',
	provider: 'fixture-jp',
	symbol: '001A',
	name: 'Stock',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};

const source: Bar = {
	session: '2024-02-29',
	availableAt: '2024-03-01T06:30:00.000Z',
	basis: 'raw',
	revision: 'source-1',
	open: 10,
	high: 14,
	low: 9,
	close: 13,
	volume: 0,
	adjustedClose: 6.5
};

const nextSession = {
	...source,
	session: '2024-03-01',
	availableAt: '2024-03-01T06:30:00Z',
	revision: 'source-2'
};

test('maps existing fixture histories for both markets and keeps availability separate from session', async () => {
	for (const provider of [createUsFixtureProvider(), createJpFixtureProvider()]) {
		const [instrument] = (await provider.instruments()).items;
		const bars = await provider.bars(instrument, '2025-01-02', '2025-01-10');
		assert.ok(bars.length > 0);
		const normalized = normalizeV03Bars(instrument, bars);
		assert.equal(normalized.length, bars.length);
		assert.equal(normalized[0].instrument_id, instrument.id);
		assert.equal(normalized[0].market, instrument.market);
		assert.equal(normalized[0].available_at, bars[0].availableAt);
		assert.equal(normalized[0].session, bars[0].session);
	}
});

test('preserves raw OHLCV, zero volume and separate string instruments without using adjustedClose', () => {
	assert.deepEqual(normalizeV03Bars(jp, [source, nextSession])[0], {
		instrument_id: jp.id,
		market: 'JP',
		session: '2024-02-29',
		provider: jp.provider,
		revision: 'source-1',
		available_at: '2024-03-01T06:30:00.000Z',
		currency: 'JPY',
		adjustment_policy: 'raw',
		open: 10,
		high: 14,
		low: 9,
		close: 13,
		volume: 0,
		open_raw: 10,
		high_raw: 14,
		low_raw: 9,
		close_raw: 13,
		volume_raw: 0,
		quality_flags: ['unverified_adjusted_close']
	});
	for (const symbol of ['0001', '001A']) {
		const instrument = Object.freeze({ ...jp, symbol });
		assert.equal(normalizeV03Bars(instrument, [source])[0].instrument_id, jp.id);
		assert.equal(instrument.symbol, symbol);
	}
});

test('keeps split-adjusted volume available for indicators without claiming raw volume', () => {
	const [bar] = normalizeV03Bars(jp, [
		{ ...source, volume: 500, volumeBasis: 'split_adjusted', adjustedClose: null }
	]);
	assert.equal(bar.adjustment_policy, 'raw');
	assert.equal(bar.close_raw, source.close);
	assert.equal(bar.volume, 500);
	assert.equal(bar.volume_raw, null);
	assert.deepEqual(bar.quality_flags, ['split_adjusted_volume']);
});

test('carries an already adjusted series without inventing raw prices or using isolated adjusted close', () => {
	for (const basis of ['split_adjusted', 'total_return_adjusted'] as const) {
		const [row] = normalizeV03Bars(jp, [{ ...source, basis }]);
		assert.equal(row.adjustment_policy, basis);
		assert.equal(row.close, 13);
		assert.equal(row.volume, 0);
		assert.equal('close_raw' in row, false);
		assert.equal('volume_raw' in row, false);
		assert.deepEqual(row.quality_flags, ['unverified_price_adjustment']);
	}
});

test('marks absent and non-finite optional fields while retaining zero', () => {
	const [missing] = normalizeV03Bars(jp, [{ ...source, volume: null, adjustedClose: null }]);
	assert.equal(missing.volume_raw, null);
	assert.deepEqual(missing.quality_flags, ['missing_volume']);
	const [nonFinite] = normalizeV03Bars(jp, [{ ...source, volume: NaN, adjustedClose: Infinity }]);
	assert.equal(nonFinite.volume, null);
	assert.equal(nonFinite.volume_raw, null);
	assert.deepEqual(nonFinite.quality_flags, [
		'missing_volume',
		'non_finite_volume',
		'non_finite_adjusted_close'
	]);
});

test('keeps optional ingestion and availability timestamps separate at exact microsecond precision', () => {
	const timestamp = '2024-03-01T06:30:00.123456Z';
	const [row] = normalizeV03Bars(jp, [{ ...source, availableAt: timestamp }]);
	assert.equal(row.available_at, timestamp);
	assert.equal('ingested_at' in row, false);
	assert.doesNotThrow(() =>
		validateNormalizedBars([{ ...row, ingested_at: '2024-02-29T06:30:00.123456+00:00' }])
	);
	for (const invalid of [
		'2024-03-01T06:30:00.1234567Z',
		'0000-03-01T06:30:00Z',
		'2024-02-30T06:30:00Z',
		'2024-03-01T06:30:00+09:00'
	]) {
		assert.throws(() => validateNormalizedBars([{ ...row, ingested_at: invalid }]), /ingestion/i);
		assert.throws(
			() => normalizeV03Bars(jp, [{ ...source, availableAt: invalid }]),
			/availability/i
		);
	}
});

test('rejects malformed source values and requires ordered, distinct sessions on one basis', () => {
	for (const bar of [
		{ ...source, high: 11 },
		{ ...source, low: 11 },
		{ ...source, close: Infinity },
		{ ...source, open: 0 },
		{ ...source, volume: -1 },
		{ ...source, session: '2023-02-29' },
		{ ...source, availableAt: '2024-02-30T06:30:00.000Z' },
		{ ...source, availableAt: '2024-03-01T06:30:00' },
		{ ...source, availableAt: '2024-03-01T24:00:00Z' }
	]) {
		assert.throws(() => normalizeV03Bars(jp, [bar]));
	}
	assert.throws(() => normalizeV03Bars(jp, [nextSession, source]), /session/i);
	assert.throws(() => normalizeV03Bars(jp, [source, { ...source, revision: 'later' }]), /session/i);
	assert.throws(
		() => normalizeV03Bars(jp, [source, { ...nextSession, basis: 'split_adjusted' }]),
		/basis/i
	);
});

test('validates nullable DTO values and detects mixed identity, malformed partial OHLC and raw values', () => {
	const [first, second] = normalizeV03Bars(jp, [source, nextSession]);
	assert.doesNotThrow(() =>
		validateNormalizedBars([
			{
				...first,
				open: null,
				open_raw: null,
				quality_flags: [...first.quality_flags, 'missing_open']
			}
		])
	);
	for (const mismatch of [
		{ instrument_id: 'other' },
		{ market: 'US' },
		{ currency: 'USD' },
		{ provider: 'other-provider' }
	] satisfies Partial<NormalizedBar>[]) {
		assert.throws(() => validateNormalizedBars([first, { ...second, ...mismatch }]), /identity/i);
	}
	assert.doesNotThrow(() => validateNormalizedBars([{ ...first, close_raw: null }]));
	assert.throws(() => validateNormalizedBars([{ ...first, open: null }]), /missing_open/);
	assert.throws(() => validateNormalizedBars([{ ...first, close_raw: 12 }]), /raw/i);
	assert.throws(() => validateNormalizedBars([{ ...first, volume_raw: -1 }]), /volume/i);
	assert.throws(() =>
		validateNormalizedBars([
			{ ...first, open: null, high: 8, quality_flags: [...first.quality_flags, 'missing_open'] }
		])
	);
});
