import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import type { ImportedMarketHistory } from '../../apps/web/src/lib/server/market-import-store.ts';
import type { MarketSplitAnalysisCoverage } from '../../apps/web/src/lib/server/market-split-store.ts';
import {
	buildPrivateAnalysisManifest,
	PrivateAnalysisInputError,
	supportsPrivateAnalysis
} from '../../apps/web/src/lib/server/v03/private-input.ts';

const session = '2026-11-27';
const observedAt = '2026-11-27T21:06:00.000Z';
const splitObservedAt = '2026-11-27T21:10:00.000Z';
const confirmedAt = '2026-11-27T21:13:00.000Z';
const benchmarkObservedAt = '2026-11-28T12:10:00.000Z';
const cutoff = '2026-11-28T13:00:00.000Z';
const stock: Instrument = {
	id: 'eodhd:US:TEST',
	provider: 'eodhd',
	symbol: 'TEST',
	name: 'Synthetic US stock',
	asset: 'stock',
	market: 'US',
	currency: 'USD',
	timezone: 'America/New_York',
	mic: 'XNAS'
};
const sox: Instrument = {
	...stock,
	id: 'eodhd:INDX:SOX',
	symbol: 'SOX.INDX',
	name: 'SOX',
	asset: 'index',
	mic: 'XXXX'
};
const calendar = exchangeSessions('US', '2025-01-01', session)?.slice(-301) ?? [];
assert.equal(calendar.length, 301);
const from = calendar[0].date;
const proof: MarketSplitAnalysisCoverage = {
	instrumentId: stock.id,
	from,
	to: session,
	requests: 1,
	events: [],
	observedAt: splitObservedAt,
	confirmedAt,
	observationOrder: 3,
	revision: 'a'.repeat(64)
};

function history(instrument: Instrument): ImportedMarketHistory {
	const seen = instrument.asset === 'index' ? benchmarkObservedAt : observedAt;
	const bars = calendar.map(({ date }, index): Bar => ({
		session: date,
		basis: 'raw',
		open: 100 + index,
		high: 102 + index,
		low: 99 + index,
		close: 101 + index,
		volume: instrument.asset === 'index' ? null : 500_000,
		volumeBasis: instrument.asset === 'index' ? undefined : 'split_adjusted',
		adjustedClose: instrument.asset === 'index' ? null : 10,
		availableAt: seen,
		revision: `source-${index}`
	}));
	return { instrument, bars, limited: false, lastObservedAt: seen, totalSessions: bars.length };
}

function fixture(index = sox, coverage: MarketSplitAnalysisCoverage | null = proof) {
	const store = {
		async getInstrument(id: string) {
			return id === stock.id ? stock : id === index.id ? index : null;
		},
		async historyAt(id: string) {
			return history(id === stock.id ? stock : index);
		}
	};
	const splits = { analysisCoverage: async () => coverage };
	return { store, splits };
}

test('the private US manifest pins the confirmed split observation and optional raw SOX calendar', async () => {
	const { store, splits } = fixture();
	assert.equal(supportsPrivateAnalysis(stock), true);
	assert.equal(supportsPrivateAnalysis(sox), false);
	assert.equal(supportsPrivateAnalysis({ ...stock, currency: 'CAD' }), false);
	const standalone = await buildPrivateAnalysisManifest(
		store,
		stock.id,
		session,
		cutoff,
		undefined,
		splits
	);
	assert.equal(standalone.version, 2);
	assert.equal(standalone.market, 'US');
	assert.equal(standalone.asOf, confirmedAt);
	assert.deepEqual(standalone.splitEvidence, {
		window: { from, to: session, notBefore: '2026-11-27T21:00:00.000Z' },
		revision: proof.revision,
		observationOrder: 3,
		observedAt: splitObservedAt,
		confirmedAt
	});
	const manifest = await buildPrivateAnalysisManifest(
		store,
		stock.id,
		session,
		cutoff,
		sox.id,
		splits
	);
	assert.equal(manifest.market, 'US');
	assert.equal(manifest.asOf, benchmarkObservedAt);
	assert.equal(manifest.wire.as_of, benchmarkObservedAt);
	assert.deepEqual(manifest.benchmark, sox);
	assert.deepEqual(
		manifest.wire.calendar.map(({ date }) => date),
		manifest.wire.benchmark_bars?.map(({ session }) => session)
	);
	assert.ok(
		manifest.wire.benchmark_bars?.every(
			(bar) => bar.adjustment_policy === 'raw' && bar.volume === null
		)
	);
	assert.deepEqual(manifest.wire.instruments, standalone.wire.instruments);
	const bars = manifest.wire.instruments[0].bars;
	assert.ok(
		bars.every(
			(bar) => bar.close === bar.close_raw && bar.volume_raw === null && bar.volume === null
		)
	);
	assert.deepEqual(
		await buildPrivateAnalysisManifest(
			store,
			stock.id,
			session,
			'2026-11-30T20:00:00.000Z',
			sox.id,
			splits
		),
		manifest
	);
	const changed = fixture(sox, { ...proof, observationOrder: 4 });
	const changedManifest = await buildPrivateAnalysisManifest(
		changed.store,
		stock.id,
		session,
		cutoff,
		sox.id,
		changed.splits
	);
	assert.notEqual(changedManifest.wire.instruments[0].bars[0].revision, bars[0].revision);
});

test('a missing confirmation, a late SOX feed, and a stock masquerading as SOX fail closed', async () => {
	const { store, splits } = fixture();
	await assert.rejects(
		buildPrivateAnalysisManifest(store, stock.id, session, cutoff),
		(error: unknown) =>
			error instanceof PrivateAnalysisInputError &&
			error.preparation?.state === 'adjustment_unverified'
	);
	await assert.rejects(
		buildPrivateAnalysisManifest(
			store,
			stock.id,
			session,
			'2026-11-28T11:59:59.999Z',
			sox.id,
			splits
		),
		{
			code: 'private_analysis_benchmark_not_ready',
			status: 409
		}
	);
	const sameTicker = { ...sox, id: 'eodhd:US:SOX', asset: 'stock' } as const;
	await assert.rejects(
		buildPrivateAnalysisManifest(
			fixture(sameTicker).store,
			stock.id,
			session,
			cutoff,
			sameTicker.id,
			splits
		),
		{
			code: 'private_analysis_invalid_benchmark',
			status: 422
		}
	);
	const malformedIndex = {
		...store,
		async historyAt(id: string) {
			const saved = await store.historyAt(id);
			if (id === sox.id) saved.bars[0].basis = 'split_adjusted';
			return saved;
		}
	};
	await assert.rejects(
		buildPrivateAnalysisManifest(malformedIndex, stock.id, session, cutoff, sox.id, splits),
		{
			code: 'private_analysis_benchmark_not_ready',
			status: 409
		}
	);
});
