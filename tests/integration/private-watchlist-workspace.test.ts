import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Bar, FeatureSnapshot, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import type { MarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import { AnalysisBatchStore, type AnalysisLease } from '../../apps/web/src/lib/server/v03/batch.ts';
import { OFFLINE_FEATURE_VERSION } from '../../apps/web/src/lib/server/v03/fixture.ts';
import { privateAnalysisWorker } from '../../apps/web/src/lib/server/v03/private-http.ts';
import { PrivateAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import { WatchlistAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const session = '2026-12-07';
const initialObservation = `${session}T08:30:00.000Z`;
const correction = `${session}T09:30:00.000Z`;
const first = 'jquants:72030';
const second = 'jquants:83060';
const missing = 'jquants:99840';
const topix = 'jquants:TOPIX';
const features = {
	sma_5: 100,
	sma_20: 100,
	sma_25: 101,
	sma_50: 99,
	sma_75: 100,
	sma_200: 90,
	ema_12: 101,
	ema_26: 99,
	ema_50: 99,
	rsi_14: 65,
	macd_line: 3,
	macd_signal: 1,
	macd_hist: 2,
	adx_14: 25,
	di_plus_14: 30,
	di_minus_14: 20,
	supertrend: 92,
	stoch_k: 72,
	stoch_d: 65,
	bb_upper: 150,
	bb_mid: 100,
	bb_lower: 50,
	bb_width: 0.15,
	atr_14: 2,
	atr_pct: 4,
	obv: 100,
	mfi_14: 70,
	rvol_20: 1.5,
	donchian_high_20: 109,
	donchian_low_20: 95,
	donchian_high_55: 150,
	donchian_low_55: 50,
	high_252: 160,
	low_252: 40,
	roc_5: 3,
	roc_20: 3,
	roc_60: 5,
	return_20_pct: 3,
	return_60_pct: 5,
	relative_strength_20: 2,
	relative_strength_60: 4,
	max_drawdown_60: -5,
	max_drawdown_252: -8
};
const validity = Object.fromEntries(Object.keys(features).map((key) => [key, true]));

let db: D1Database;
let bucket: R2Bucket;

before(async () => {
	const bindings = await runtime.getBindings<{ DB: D1Database; HISTORY: R2Bucket }>();
	db = bindings.DB;
	bucket = bindings.HISTORY;
	for (const filename of [
		'002_analysis_batch',
		'010_market_import',
		'012_market_watchlist',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'020_analysis_source',
		'021_analysis_scope',
		'022_private_watchlist_preparation'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${filename}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	await new MarketWatchlistStore(db).add('jquants', '9984 8306 7203');
	for (const id of [first, second, topix]) await savePrices(id, initialObservation);
});

after(async () => runtime.dispose());

async function savePrices(id: string, observedAt: string, latest = 110) {
	const index = id === topix;
	const instrument: Instrument = {
		id,
		provider: 'jquants',
		symbol: id.split(':')[1],
		name: index ? 'TOPIX' : 'Synthetic Japanese listing',
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: index ? 'index' : 'stock'
	};
	const calendar = exchangeSessions('JP', '2025-01-01', session);
	assert.ok(calendar);
	const bars = calendar.slice(-301).map(({ date }): Bar => {
		const close = index ? 1000 : date === session ? latest : 100;
		return {
			session: date,
			revision: `${id}:${date}:${close}`,
			open: close,
			high: close + 2,
			low: close - 2,
			close,
			volume: index ? null : 2_000_000,
			volumeBasis: 'raw',
			adjustedClose: null,
			...(index ? {} : { adjustment: { kind: 'none', factor: 1 } }),
			basis: 'raw',
			availableAt: observedAt
		};
	});
	await new MarketImportStore(db, bucket).save({
		instrument,
		bars,
		from: bars[0].session,
		to: session,
		requests: 1,
		observedAt
	});
}

function worker(action: string, run: string, body: Record<string, unknown>) {
	const url = new URL(
		`/api/v1/private-analysis/worker/${run}/${action}`,
		'https://trendivis.example'
	);
	return privateAnalysisWorker({
		url,
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}),
		params: { run, action },
		locals: { authOrigin: new URL(url.origin), passkeySession: null, privateAnalysisWorker: true },
		platform: { env: { DB: db, HISTORY: bucket } }
	});
}

async function claim(run: string) {
	const response = await worker('claim', run, {});
	assert.equal(response.status, 200);
	const { leaseToken } = (await response.json()) as AnalysisLease;
	const inputResponse = await worker('input', run, { leaseToken });
	assert.equal(inputResponse.status, 200);
	const received = (await inputResponse.json()) as {
		manifestHash: string;
		input: MarketAnalysisInput;
	};
	return { leaseToken, ...received };
}

function workerResult(job: Awaited<ReturnType<typeof claim>>, failed?: string) {
	const { leaseToken, manifestHash, input } = job;
	const benchmark = input.benchmark_bars;
	assert.ok(benchmark);
	const counts = new Map<string, number>();
	const snapshots: Record<string, FeatureSnapshot[]> = {};
	for (const { id, bars } of input.instruments) {
		if (id === failed) continue;
		let available = 0;
		snapshots[id] = bars.map((bar, index) => {
			const month = bar.session.slice(0, 7);
			counts.set(month, (counts.get(month) ?? 0) + 1);
			available = Math.max(
				available,
				Date.parse(bar.available_at),
				Date.parse(input.calendar[index].closes_at),
				Date.parse(benchmark[index].available_at)
			);
			return {
				instrument_id: id,
				market: 'JP',
				session: bar.session,
				available_at: new Date(available).toISOString(),
				price_basis: bar.adjustment_policy,
				feature_version: OFFLINE_FEATURE_VERSION,
				input_revision: `sha256:${'0'.repeat(64)}`,
				features: { ...features, obv: index * 100 },
				validity,
				unavailable_reasons: {},
				quality_flags: []
			};
		});
	}
	return {
		leaseToken,
		manifestHash,
		snapshots,
		failures: failed ? { [failed]: 'feature_input_invalid' } : {},
		partitions: [...counts].map(([month, rows]) => ({ month, rows, data: btoa('PAR1testPAR1') }))
	};
}

async function prepare(workspace: WatchlistAnalysisWorkspace, cutoff: string) {
	const { id } = await workspace.preparation.create(session, cutoff);
	for (let index = 0; index < 4; index++) await workspace.preparation.advance(id);
	assert.equal((await workspace.preparation.get(id))?.status, 'ready');
	return id;
}

test('ranks a frozen TOPIX watchlist and preserves its publication when a corrected run is partial', async () => {
	const workspace = new WatchlistAnalysisWorkspace(db, bucket);
	const cutoff = `${session}T09:00:00.000Z`;
	const { id: pending } = await workspace.preparation.create(session, cutoff);
	await assert.rejects(workspace.queue(pending), { code: 'watchlist_preparation_incomplete' });
	const ready = await prepare(workspace, cutoff);
	const queued = await workspace.queue(ready);
	assert.deepEqual(await workspace.queue(ready), queued);
	assert.equal((await workspace.preparation.latest())?.runKey, queued.runKey);
	const job = await claim(queued.runKey);
	assert.deepEqual(
		job.input.instruments.map(({ id }) => id),
		[first, second]
	);
	assert.equal(job.input.benchmark_bars?.length, 301);
	assert.equal(job.input.benchmark_bars?.[0].instrument_id, topix);
	assert.equal(job.input.as_of, initialObservation);
	assert.equal((await worker('finish', queued.runKey, workerResult(job))).status, 200);
	assert.equal((await worker('finish', queued.runKey, workerResult(job))).status, 200);
	const published = await workspace.batch.getPublished('JP', session);
	assert.ok(published);
	assert.equal(published.stale, false);
	assert.deepEqual(published.result.requestedInstrumentIds, [first, second, missing]);
	assert.deepEqual(
		published.result.exclusions.map(({ instrumentId }) => instrumentId),
		[missing]
	);
	assert.deepEqual(
		published.result.analysis.rankings.map(({ instrument_id, rank }) => [instrument_id, rank]),
		[
			[first, 1],
			[second, 2]
		]
	);
	assert.ok(
		published.result.partitions.every(({ key }) =>
			key.startsWith('analysis-v03/private/watchlist/normalized/')
		)
	);
	assert.equal(await new AnalysisBatchStore(db, bucket).getRun(queued.runKey), null);
	assert.equal(await new PrivateAnalysisWorkspace(db, bucket).batch.getPublished('JP'), null);
	const sameHistory = await prepare(workspace, `${session}T09:15:00.000Z`);
	assert.ok(queued.manifestKey);
	const olderVersion = await workspace.batch.enqueue({
		market: 'JP',
		sessionDate: session,
		inputManifestHash: queued.inputManifestHash,
		inputCutoffAt: queued.inputCutoffAt,
		manifestKey: queued.manifestKey,
		eligibleInstrumentIds: queued.eligibleInstrumentIds,
		featureVersion: 'previous-feature-version',
		strategyVersion: queued.strategyVersion
	});
	await workspace.preparation.attachRun(sameHistory, olderVersion.runKey);
	assert.equal((await workspace.queue(sameHistory)).runKey, olderVersion.runKey);

	await savePrices(first, correction, 111);
	const revised = await workspace.queue(await prepare(workspace, `${session}T10:00:00.000Z`));
	assert.notEqual(revised.runKey, queued.runKey);
	const revisedJob = await claim(revised.runKey);
	assert.equal(revisedJob.input.instruments[0].bars.at(-1)?.close, 111);
	const response = await worker('finish', revised.runKey, workerResult(revisedJob, second));
	assert.equal(response.status, 200);
	const partial = (await response.json()) as { status: string };
	assert.equal(partial.status, 'partial');
	const preserved = await workspace.batch.getPublished('JP', session);
	assert.equal(preserved?.stale, true);
	assert.equal(preserved?.run.runKey, queued.runKey);
});
