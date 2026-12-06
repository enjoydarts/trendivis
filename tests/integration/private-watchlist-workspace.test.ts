import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Bar, FeatureSnapshot, Instrument, SignalEvent } from '@trendivis/contracts';
import { analyzeV03Market } from '@trendivis/core';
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
const expired = '2000-01-01T00:00:00.000Z';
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
		'022_private_watchlist_preparation',
		'024_watchlist_chunk_inputs',
		'025_watchlist_chunk_results',
		'027_private_watchlist_outcomes'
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

function workerResult(job: Awaited<ReturnType<typeof claim>>, failed?: string, rankEntry?: string) {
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
				features: {
					...features,
					obv: index * 100,
					...(id === rankEntry ? { relative_strength_20: index === bars.length - 1 ? 20 : -5 } : {})
				},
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
	const { id, instrumentIds } = await workspace.preparation.create(session, cutoff);
	for (let index = 0; index <= instrumentIds.length; index++)
		await workspace.preparation.advance(id);
	assert.equal((await workspace.preparation.get(id))?.status, 'ready');
	return id;
}

type ChunkInput = {
	protocol: 2;
	manifestHash: string;
	partCount: number;
	part: { index: number; input: MarketAnalysisInput } | null;
};

async function chunkLease(run: string) {
	const response = await worker('claim', run, {});
	assert.equal(response.status, 200);
	return (await response.json()) as AnalysisLease;
}

async function nextChunk(run: string, leaseToken: string) {
	const response = await worker('input', run, { leaseToken });
	assert.equal(response.status, 200);
	const input = (await response.json()) as ChunkInput;
	assert.equal(input.protocol, 2);
	return input;
}

async function releaseAtRetry(run: string) {
	await db
		.prepare('UPDATE analysis_runs SET retry_after_at = ? WHERE run_key = ?')
		.bind(expired, run)
		.run();
}

async function capturedSignals(runKey: string) {
	return (
		await db
			.prepare(
				`SELECT signal.event_id, signal.event_json, signal.first_run_key,
					signal.first_published_at, signal.first_input_manifest_hash, signal.first_session_date
				FROM private_watchlist_run_signals AS lookup
				JOIN private_watchlist_signals AS signal ON signal.event_id = lookup.event_id
				WHERE lookup.run_key = ? ORDER BY signal.event_id`
			)
			.bind(runKey)
			.all<{
				event_id: string;
				event_json: string;
				first_run_key: string;
				first_published_at: string;
				first_input_manifest_hash: string;
				first_session_date: string;
			}>()
	).results;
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
	const initialSignals = await capturedSignals(queued.runKey);
	assert.ok(initialSignals.length > 0);
	assert.deepEqual(
		initialSignals.map(({ event_json }) => JSON.parse(event_json)),
		[...published.result.analysis.events].sort((a, b) =>
			a.event_id < b.event_id ? -1 : Number(a.event_id > b.event_id)
		)
	);
	assert.ok(
		initialSignals.every(
			(signal) =>
				signal.first_run_key === queued.runKey &&
				signal.first_published_at === published.publishedAt &&
				signal.first_input_manifest_hash === queued.inputManifestHash &&
				signal.first_session_date === session
		)
	);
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
	assert.deepEqual(await capturedSignals(revised.runKey), []);
	const preserved = await workspace.batch.getPublished('JP', session);
	assert.equal(preserved?.stale, true);
	assert.equal(preserved?.run.runKey, queued.runKey);

	// Exercise the real six-symbol path against an already-published legacy result.
	const extras = ['30000', '40000', '50000', '60000'];
	await new MarketWatchlistStore(db).add('jquants', extras.join(' '));
	for (const symbol of extras) await savePrices(`jquants:${symbol}`, initialObservation);
	const chunked = await workspace.queue(await prepare(workspace, `${session}T10:05:00.000Z`));
	assert.equal(chunked.eligibleCount, 6);
	assert.equal(
		(await workspace.queue(await prepare(workspace, `${session}T10:10:00.000Z`))).runKey,
		chunked.runKey
	);
	const lease = await chunkLease(chunked.runKey);
	const group0 = await nextChunk(chunked.runKey, lease.leaseToken);
	assert.equal(group0.partCount, 2);
	assert.equal(group0.part?.index, 0);
	assert.equal(group0.part?.input.instruments.length, 5);
	assert.ok(group0.part);
	const firstOutput = workerResult({
		leaseToken: lease.leaseToken,
		manifestHash: group0.manifestHash,
		input: group0.part.input
	});
	const submitted = { ...firstOutput, partIndex: group0.part.index };
	assert.equal(
		(
			await worker('finish', chunked.runKey, {
				leaseToken: lease.leaseToken,
				manifestHash: group0.manifestHash
			})
		).status,
		409
	);
	assert.equal((await worker('part', chunked.runKey, { ...submitted, partIndex: 2 })).status, 422);
	assert.equal(
		(await worker('part', chunked.runKey, { ...submitted, manifestHash: 'f'.repeat(64) })).status,
		422
	);
	assert.equal((await worker('part', chunked.runKey, submitted)).status, 200);
	assert.equal((await worker('part', chunked.runKey, submitted)).status, 200);

	const expiringBucket = new Proxy(bucket, {
		get(target, property) {
			if (property === 'get') {
				return async (key: string) => {
					await db
						.prepare('UPDATE analysis_runs SET lease_expires_at = ? WHERE run_key = ?')
						.bind(expired, chunked.runKey)
						.run();
					return target.get(key);
				};
			}
			const value = Reflect.get(target, property);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	await assert.rejects(
		new WatchlistAnalysisWorkspace(db, expiringBucket).submitPart(
			chunked.runKey,
			lease.leaseToken,
			submitted
		),
		{ status: 409, code: 'invalid_lease' }
	);
	const replacement = await chunkLease(chunked.runKey);
	assert.notEqual(replacement.leaseToken, lease.leaseToken);
	assert.equal((await worker('part', chunked.runKey, submitted)).status, 409);
	const group1 = await nextChunk(chunked.runKey, replacement.leaseToken);
	assert.equal(group1.part?.index, 1);
	assert.deepEqual(
		group1.part?.input.instruments.map(({ id }) => id),
		[second]
	);
	assert.ok(group1.part);
	const failedPart = workerResult(
		{
			leaseToken: replacement.leaseToken,
			manifestHash: group1.manifestHash,
			input: group1.part.input
		},
		second
	);
	assert.equal((await worker('part', chunked.runKey, { ...failedPart, partIndex: 1 })).status, 200);
	assert.equal((await nextChunk(chunked.runKey, replacement.leaseToken)).part, null);
	const failedRun = await worker('finish', chunked.runKey, {
		leaseToken: replacement.leaseToken,
		manifestHash: group1.manifestHash
	});
	assert.equal(failedRun.status, 200);
	assert.equal(((await failedRun.json()) as { status: string }).status, 'partial');
	assert.deepEqual(await capturedSignals(chunked.runKey), []);
	assert.equal((await workspace.batch.getPublished('JP', session))?.run.runKey, queued.runKey);

	assert.equal((await workspace.batch.retry(chunked.runKey))?.status, 'queued');
	await releaseAtRetry(chunked.runKey);
	const retry = await chunkLease(chunked.runKey);
	const remaining = await nextChunk(chunked.runKey, retry.leaseToken);
	assert.equal(remaining.part?.index, 1);
	assert.ok(remaining.part);
	const lastOutput = workerResult(
		{
			leaseToken: retry.leaseToken,
			manifestHash: remaining.manifestHash,
			input: remaining.part.input
		},
		undefined,
		second
	);
	assert.equal((await worker('part', chunked.runKey, { ...lastOutput, partIndex: 1 })).status, 200);
	assert.equal((await nextChunk(chunked.runKey, retry.leaseToken)).part, null);
	const finish = { leaseToken: retry.leaseToken, manifestHash: remaining.manifestHash };
	assert.equal((await worker('finish', chunked.runKey, finish)).status, 200);
	assert.equal((await worker('finish', chunked.runKey, finish)).status, 200);
	const final = await workspace.batch.getPublished('JP', session);
	assert.ok(final);
	assert.equal(final.run.runKey, chunked.runKey);
	assert.equal(final.stale, false);
	assert.ok('historyParts' in final.result);
	assert.equal(final.result.historyParts.length, 2);
	const expected = analyzeV03Market({
		market: 'JP',
		session,
		asOf: remaining.part.input.as_of,
		sessions: remaining.part.input.calendar.map(({ date }) => date),
		instruments: [
			...group0.part.input.instruments.map(({ id, bars }) => ({
				instrument_id: id,
				bars,
				snapshots: firstOutput.snapshots[id]
			})),
			...remaining.part.input.instruments.map(({ id, bars }) => ({
				instrument_id: id,
				bars,
				snapshots: lastOutput.snapshots[id]
			}))
		]
	});
	assert.deepEqual(final.result.analysis, expected);
	const finalSignals = await capturedSignals(chunked.runKey);
	assert.deepEqual(
		finalSignals.map(({ event_id }) => event_id),
		expected.events.map(({ event_id }) => event_id).sort()
	);
	const repeatedSignals = finalSignals.filter(
		({ first_run_key }) => first_run_key === queued.runKey
	);
	assert.ok(repeatedSignals.length > 0);
	for (const repeated of repeatedSignals) {
		assert.deepEqual(
			repeated,
			initialSignals.find(({ event_id }) => event_id === repeated.event_id)
		);
	}
	const newSignals = finalSignals.filter(({ first_run_key }) => first_run_key === chunked.runKey);
	assert.ok(newSignals.length > 0);
	assert.ok(newSignals.every(({ first_published_at }) => first_published_at === final.publishedAt));
	assert.ok(
		final.result.analysis.events.some(
			({ instrument_id, strategy_id }) =>
				instrument_id === second && strategy_id === 'relative_strength'
		)
	);
});

test('competing completions on one lease capture only the committed snapshot', async () => {
	const at = '2026-12-09T09:05:00.000Z';
	const batchInput = { market: 'JP', sessionDate: '2026-12-09' } as const;
	let release!: () => void;
	const bothStaged = new Promise<void>((resolve) => {
		release = resolve;
	});
	let staged = 0;
	const batch = new AnalysisBatchStore<SignalEvent[]>(
		db,
		{
			get: (key) => bucket.get(key),
			async put(key, value, options) {
				const saved = await bucket.put(key, value, options);
				if (++staged === 2) release();
				await bothStaged;
				return saved;
			}
		},
		{
			source: 'private',
			scope: 'watchlist',
			now: () => Date.parse(at),
			publicationEvents: (events) => events
		}
	);
	const run = await batch.enqueue({
		...batchInput,
		inputManifestHash: 'b'.repeat(64),
		inputCutoffAt: '2026-12-09T09:00:00.000Z',
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: 'prospective-race/1',
		eligibleInstrumentIds: [first]
	});
	const lease = await batch.claim(run.runKey);
	assert.ok(lease);
	const { leaseToken } = lease;
	function finish(strategyId: string) {
		return batch.finish(run.runKey, leaseToken, {
			completedInstrumentIds: [first],
			candidateCount: 1,
			result: [
				{
					event_id: `JP:${first}:${strategyId}:${run.strategyVersion}:${run.sessionDate}:bull`,
					instrument_id: first,
					strategy_id: strategyId,
					strategy_version: run.strategyVersion,
					engine_version: run.featureVersion,
					data_revision: `sha256:${'b'.repeat(64)}`,
					event_date: run.sessionDate,
					observed_date: run.sessionDate,
					observed_at: run.inputCutoffAt,
					direction: 'bull',
					score: 90,
					quality_flags: [],
					evidence_ids: []
				}
			]
		});
	}
	const completions = await Promise.all([finish('breakout_20'), finish('trend_follow')]);
	assert.ok(completions.every((result) => result?.status === 'complete'));
	const published = await batch.getPublished('JP', run.sessionDate);
	assert.equal(published?.publishedAt, at);
	const captured = await capturedSignals(run.runKey);
	assert.deepEqual(
		captured.map(({ event_json }) => JSON.parse(event_json)),
		published?.result
	);
	assert.equal(captured.length, 1);
});
