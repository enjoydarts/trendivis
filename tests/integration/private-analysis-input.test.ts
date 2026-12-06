import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import type { ImportedMarketHistory } from '../../apps/web/src/lib/server/market-import-store.ts';
import {
	buildPrivateAnalysisManifest,
	PrivateAnalysisInputError
} from '../../apps/web/src/lib/server/v03/private-input.ts';

const session = '2026-12-07';
const observation = '2026-12-07T08:30:00.000Z';
const benchmarkObservation = '2026-12-07T08:45:00.000Z';
const cutoff = '2026-12-07T09:00:00.000Z';
const instrument: Instrument = {
	id: 'jquants:12340',
	provider: 'jquants',
	symbol: '12340',
	market: 'JP',
	mic: 'XTKS',
	timezone: 'Asia/Tokyo',
	currency: 'JPY',
	asset: 'stock',
	name: 'Today’s name'
};
const historical = { ...instrument, name: 'Name when observed' };
const benchmark: Instrument = { ...historical, id: 'jquants:benchmark', asset: 'index' };

function history(selected: Instrument, observedAt = observation): ImportedMarketHistory {
	const schedule = exchangeSessions('JP', '2025-01-01', session);
	assert.ok(schedule);
	const bars = schedule.slice(-301).map(({ date }, offset): Bar => {
		const split = date === session && selected.asset !== 'index';
		const close = split ? 100 : 200;
		return {
			session: date,
			open: close,
			high: close + 2,
			low: close - 2,
			close,
			volume: selected.asset === 'index' ? null : 500_000,
			adjustedClose: null,
			adjustment: split ? { kind: 'split', factor: 0.5 } : { kind: 'none', factor: 1 },
			availableAt: observedAt,
			basis: 'raw',
			revision: String(offset)
		};
	});
	return {
		instrument: selected,
		bars,
		totalSessions: bars.length,
		limited: false,
		lastObservedAt: observedAt
	};
}

test('binds the selected JP instrument, split basis and confirmed sessions to a stable manifest', async () => {
	const observed = history(historical);
	const store: Parameters<typeof buildPrivateAnalysisManifest>[0] = {
		getInstrument: async () => instrument,
		async historyAt(id, windows, asOf) {
			assert.equal(id, instrument.id);
			assert.ok(asOf >= cutoff);
			assert.equal(windows.length, 301);
			assert.deepEqual(windows.at(-1), { session, notBefore: '2026-12-07T08:00:00.000Z' });
			return observed;
		}
	};
	const manifest = await buildPrivateAnalysisManifest(store, instrument.id, session, cutoff);
	assert.equal(manifest.version, 1);
	assert.equal(manifest.market, 'JP');
	assert.equal(manifest.session, session);
	assert.equal(manifest.asOf, observation);
	assert.equal(manifest.wire.as_of, observation);
	assert.deepEqual(manifest.instrument, historical);
	assert.deepEqual(manifest.wire.calendar.at(-1), {
		date: session,
		closes_at: '2026-12-07T06:30:00.000Z'
	});
	const series = manifest.wire.instruments[0];
	assert.equal(series.id, historical.id);
	assert.equal(series.bars.length, 301);
	assert.equal(series.bars[0].adjustment_policy, 'split_adjusted');
	assert.equal(series.bars[0].close, 100);
	assert.equal(series.bars[0].volume_raw, 500_000);
	assert.equal(manifest.wire.benchmark_bars, undefined);
	assert.deepEqual(
		await buildPrivateAnalysisManifest(store, instrument.id, session, '2026-12-08T09:00:00.000Z'),
		manifest
	);
});

test('returns explicit preparation state for missing sessions without accepting a short manifest', async () => {
	const observed = history(historical);
	observed.bars.splice(150, 1);
	observed.totalSessions--;
	const store = { getInstrument: async () => instrument, historyAt: async () => observed };
	await assert.rejects(
		buildPrivateAnalysisManifest(store, instrument.id, session, cutoff),
		(error: unknown) =>
			error instanceof PrivateAnalysisInputError &&
			error.status === 409 &&
			error.preparation?.state === 'confirmed_history_short'
	);
});

test('rejects unsupported historically observed instrument metadata', async () => {
	const store = {
		getInstrument: async () => instrument,
		historyAt: async () => history({ ...historical, asset: 'commodity' })
	};
	await assert.rejects(buildPrivateAnalysisManifest(store, instrument.id, session, cutoff), {
		status: 422,
		code: 'private_analysis_unsupported_instrument'
	});
});

test('rejects a post-cutoff history and an invalid cutoff', async () => {
	const store = {
		getInstrument: async () => instrument,
		historyAt: async () => history(historical, '2026-12-07T09:30:00.000Z')
	};
	await assert.rejects(buildPrivateAnalysisManifest(store, instrument.id, session, cutoff), {
		status: 409,
		code: 'private_analysis_input_not_ready'
	});
	await assert.rejects(buildPrivateAnalysisManifest(store, instrument.id, session, '1Z'), {
		status: 400,
		code: 'private_analysis_invalid_request'
	});
});

test('accepts a confirmed same-session JPY benchmark only when one was selected', async () => {
	const store = {
		getInstrument: async (id: string) => (id === instrument.id ? instrument : benchmark),
		historyAt: async (id: string) =>
			id === instrument.id ? history(historical) : history(benchmark, benchmarkObservation)
	};
	const manifest = await buildPrivateAnalysisManifest(
		store,
		instrument.id,
		session,
		cutoff,
		benchmark.id
	);
	assert.deepEqual(manifest.benchmark, benchmark);
	assert.equal(manifest.asOf, benchmarkObservation);
	assert.equal(manifest.wire.as_of, benchmarkObservation);
	assert.equal(manifest.wire.benchmark_bars?.at(-1)?.session, session);
	assert.equal(manifest.wire.benchmark_bars?.at(-1)?.adjustment_policy, 'raw');
	await assert.rejects(
		buildPrivateAnalysisManifest(
			{ ...store, getInstrument: async () => instrument },
			instrument.id,
			session,
			cutoff,
			benchmark.id
		),
		{ status: 422, code: 'private_analysis_invalid_benchmark' }
	);
});
