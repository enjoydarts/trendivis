import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Bar, FeatureSnapshot, Instrument, SignalEvent } from '@trendivis/contracts';
import {
	analyzeV03Market,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG,
	type V03PreparedInstrument
} from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import type { MarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import { writeArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import {
	AnalysisBatchStore,
	AnalysisSnapshotIntegrityError,
	type AnalysisLease,
	type AnalysisRun
} from '../../apps/web/src/lib/server/v03/batch.ts';
import { OFFLINE_FEATURE_VERSION } from '../../apps/web/src/lib/server/v03/fixture.ts';
import {
	privateAnalysisWorker,
	privateWatchlistRankings
} from '../../apps/web/src/lib/server/v03/private-http.ts';
import { PrivateAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import { PrivateResearchWorkspace } from '../../apps/web/src/lib/server/v03/private-research.ts';
import {
	buildPrivateResearchInput,
	selectPrivateResearchCandidates
} from '../../apps/web/src/lib/server/v03/private-research-report.ts';
import { v03Grade } from '../../packages/core/src/v03-score.ts';
import { reconstructWatchlistPublication } from '../../scripts/reconstruct-watchlist-publication.ts';
import {
	chunkedWatchlistManifestScope,
	WatchlistChunkAnalysis,
	type ChunkedWatchlistManifest
} from '../../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';
import { WatchlistChunkResultStore } from '../../apps/web/src/lib/server/v03/watchlist-chunk-results.ts';
import { PrivateWatchlistPreparationStore } from '../../apps/web/src/lib/server/v03/watchlist-preparation.ts';
import { WatchlistPublicationReader } from '../../apps/web/src/lib/server/v03/watchlist-publication.ts';
import { WatchlistRankingIndex } from '../../apps/web/src/lib/server/v03/watchlist-ranking-index.ts';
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
		'026_private_watchlist_research',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'031_watchlist_chunk_frontiers',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'034_watchlist_preparation_progress',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		'038_watchlist_receipt_outcomes',
		'039_private_watchlist_cohorts',
		'040_private_research_availability',
		'043_private_watchlist_holdouts',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${filename}.sql`, import.meta.url),
			'utf8'
		);
		const statements =
			filename === '040_private_research_availability' ||
			filename === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';');
		await db.batch(
			statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement))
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

function worker(action: string, run: string, body: Record<string, unknown>, history = bucket) {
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
		platform: { env: { DB: db, HISTORY: history } }
	});
}

function rankings(query: string, history: R2Bucket = bucket, owner = true) {
	const url = new URL(
		`/api/v1/private-analysis/watchlist/rankings?${query}`,
		'https://trendivis.example'
	);
	return privateWatchlistRankings({
		url,
		request: new Request(url),
		params: {},
		locals: {
			authOrigin: new URL(url.origin),
			passkeySession: owner
				? ({} as NonNullable<
						Parameters<typeof privateAnalysisWorker>[0]['locals']['passkeySession']
					>)
				: null,
			privateAnalysisWorker: !owner
		},
		platform: { env: { DB: db, HISTORY: history } }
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
	assert.ok(!('format' in published.result));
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
	const previousRanking = await rankings(`date=${session}&limit=1`);
	assert.equal(previousRanking.status, 200);
	const previousPage = (await previousRanking.json()) as { cursor: string };
	assert.ok(previousPage.cursor);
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
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM watchlist_rank_inputs WHERE run_key = ?')
			.bind(chunked.runKey)
			.first<number>('n'),
		5
	);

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
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM watchlist_rank_materializations WHERE run_key = ?')
			.bind(chunked.runKey)
			.first<number>('n'),
		0
	);
	assert.equal((await workspace.batch.getPublished('JP', session))?.run.runKey, queued.runKey);

	// A successful receipt from before indexing, or an interrupted submit, can be recovered at finish.
	await db.batch([
		db
			.prepare('DELETE FROM watchlist_rank_inputs WHERE run_key = ? AND part_index = 0')
			.bind(chunked.runKey),
		db
			.prepare('DELETE FROM watchlist_rank_parts WHERE run_key = ? AND part_index = 0')
			.bind(chunked.runKey)
	]);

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
	const incremental = { ...finish, finalization: 'incremental' };
	assert.equal(
		(await worker('finish', chunked.runKey, { ...incremental, manifestHash: 'f'.repeat(64) }))
			.status,
		422
	);
	assert.equal(
		(await worker('finish', chunked.runKey, { ...incremental, leaseToken: replacement.leaseToken }))
			.status,
		409
	);
	async function assertStillPrivate() {
		const active = await workspace.batch.getRun(chunked.runKey);
		assert.equal(active?.status, 'active');
		assert.equal(active.publishedAt, null);
		assert.equal(active.attempts, retry.run.attempts);
		assert.equal((await workspace.batch.getPublished('JP', session))?.run.runKey, queued.runKey);
		assert.equal((await workspace.batch.getPublished('JP'))?.run.runKey, queued.runKey);
		assert.deepEqual(await capturedSignals(chunked.runKey), []);
	}
	await assertStillPrivate();
	for (const phase of ['rank_inputs', 'ranked_shards'] as const) {
		const progress = await worker('finish', chunked.runKey, incremental);
		assert.equal(progress.status, 202);
		assert.deepEqual(await progress.json(), {
			state: 'finalizing',
			phase,
			manifestHash: finish.manifestHash,
			partCount: 2,
			completedParts: 2
		});
		await assertStillPrivate();
		assert.equal(
			await db
				.prepare('SELECT COUNT(*) AS n FROM watchlist_ranked_parts WHERE run_key = ?')
				.bind(chunked.runKey)
				.first<number>('n'),
			phase === 'rank_inputs' ? 0 : 2
		);
	}
	await db
		.prepare('DELETE FROM watchlist_ranking_parts WHERE run_key = ? AND part_index = 1')
		.bind(chunked.runKey)
		.run();
	const recoveredIndex = await worker('finish', chunked.runKey, incremental);
	assert.equal(recoveredIndex.status, 202);
	assert.deepEqual(await recoveredIndex.json(), {
		state: 'finalizing',
		phase: 'ranked_shards',
		manifestHash: finish.manifestHash,
		partCount: 2,
		completedParts: 2
	});
	const activeCursor = encodeURIComponent(btoa(`${chunked.runKey}|all|1`));
	assert.equal((await rankings(`date=${session}&cursor=${activeCursor}`)).status, 400);
	const projected = await db
		.prepare(
			`SELECT part.part_index, part.artifact_sha256, row.payload_json
			FROM watchlist_ranking_parts AS part JOIN watchlist_ranking_rows AS row USING (run_key, part_index)
			WHERE part.run_key = ?1 AND part.part_index = (
				SELECT min(part_index) FROM watchlist_ranking_rows WHERE run_key = ?1
			) ORDER BY row.instrument_id`
		)
		.bind(chunked.runKey)
		.all<{ part_index: number; artifact_sha256: string; payload_json: string }>();
	assert.ok(projected.results.length > 0);
	const firstIndexed = projected.results[0];
	const storedRows = projected.results.map(({ payload_json }) => JSON.parse(payload_json));
	const rankingIndex = new WatchlistRankingIndex(db);
	const inputs = {
		partIndex: firstIndexed.part_index,
		artifactHash: firstIndexed.artifact_sha256,
		instruments: storedRows.map(({ instrument }) => instrument),
		candidates: storedRows.map(({ ranking }) => ranking)
	};
	await rankingIndex.stage(chunked.runKey, [inputs]);
	const changed = inputs.candidates.map((candidate, index) =>
		index === 0 ? { ...candidate, score: candidate.score === 0 ? 1 : 0 } : candidate
	);
	await assert.rejects(
		rankingIndex.stage(chunked.runKey, [{ ...inputs, candidates: changed }]),
		/ranking rows do not cover/
	);
	await db
		.prepare('DELETE FROM watchlist_staged_event_parts WHERE run_key = ? AND part_index = 0')
		.bind(chunked.runKey)
		.run();
	const different = await writeArtifact(bucket, 'test/ranked-part-integrity', { wrong: true });
	const corruptCache = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get') {
				return (key: string) => target.get(key.includes('/ranked-parts/') ? different.key : key);
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	await assert.rejects(
		new WatchlistChunkAnalysis(db, corruptCache, workspace.preparation).finalize(
			retry.run,
			retry.leaseToken,
			finish
		),
		/Analysis artifact is corrupted/
	);
	assert.equal((await workspace.batch.getPublished('JP', session))?.run.runKey, queued.runKey);
	const pipeline = new WatchlistChunkAnalysis(db, bucket, workspace.preparation);
	const preparedOutput = await pipeline.finalize(retry.run, retry.leaseToken, finish);
	assert.equal((await workspace.batch.getPublished('JP', session))?.run.runKey, queued.runKey);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM watchlist_ranked_parts WHERE run_key = ?')
			.bind(chunked.runKey)
			.first<number>('n'),
		2
	);
	const cachedBucket = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get')
				return async (key: string) => {
					assert.doesNotMatch(key, /\/(ranked-parts|chunks)\//);
					return target.get(key);
				};
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const replayedOutput = await new WatchlistChunkAnalysis(
		db,
		cachedBucket,
		workspace.preparation
	).finalize(retry.run, retry.leaseToken, finish);
	assert.deepEqual(replayedOutput, preparedOutput);
	const completed = await worker('finish', chunked.runKey, incremental, cachedBucket);
	assert.equal(completed.status, 200);
	const completedRun = await completed.json();
	const replay = await worker('finish', chunked.runKey, incremental);
	assert.equal(replay.status, 200);
	assert.deepEqual(await replay.json(), completedRun);
	const legacyReplay = await worker('finish', chunked.runKey, finish);
	assert.equal(legacyReplay.status, 200);
	assert.deepEqual(await legacyReplay.json(), completedRun);
	const final = await workspace.batch.getPublished('JP', session);
	assert.ok(final);
	assert.equal(final.run.runKey, chunked.runKey);
	assert.equal(final.stale, false);
	assert.deepEqual(final.result, {
		format: 'watchlist-indexed-v1',
		manifestHash: remaining.manifestHash,
		partCount: 2
	});
	const intents = await db
		.prepare(
			`SELECT artifact_key, settled_at FROM private_analysis_artifact_intents
		WHERE run_key = ? ORDER BY artifact_key`
		)
		.bind(chunked.runKey)
		.all<{ artifact_key: string; settled_at: string | null }>();
	assert.ok(intents.results.every(({ settled_at }) => settled_at !== null));
	const artifactKinds = new Set(
		intents.results.map(({ artifact_key }) =>
			artifact_key.startsWith('analysis/v1/') ? 'snapshot' : artifact_key.split('/')[3]
		)
	);
	assert.deepEqual([...artifactKinds].sort(), ['chunks', 'features', 'ranked-parts', 'snapshot']);
	const finalResult = await reconstructWatchlistPublication(db, bucket, final.run, final.result);
	assert.ok('historyParts' in finalResult);
	assert.equal(finalResult.historyParts.length, 2);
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
	assert.deepEqual(finalResult.analysis, expected);
	const openedKeys: string[] = [];
	const oneShard = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get') {
				return (key: string) => {
					assert.match(key, /\/ranked-parts\//);
					openedKeys.push(key);
					return target.get(key);
				};
			}
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const publication = await new WatchlistPublicationReader(db, oneShard).open({
		runKey: final.run.runKey
	});
	assert.ok(publication);
	assert.equal(publication.header.requested, finalResult.requestedInstrumentIds.length);
	assert.equal(publication.header.included, finalResult.instruments.length);
	assert.deepEqual(publication.header.benchmark, finalResult.benchmark);
	assert.deepEqual(
		publication.header.researchCandidateIds,
		selectPrivateResearchCandidates(final.run, finalResult)
	);
	assert.deepEqual((await publication.exclusions({})).items, finalResult.exclusions);
	const ranking = await publication.rankings({ direction: null, limit: 1 });
	assert.equal(ranking.previousBefore, null);
	assert.equal(ranking.nextAfter, 1);
	const next = await publication.rankings({ direction: null, after: 1, limit: 1 });
	assert.equal(next.previousBefore, 2);
	const back = await publication.rankings({ direction: null, before: 2, limit: 1 });
	assert.deepEqual(back.items, ranking.items);
	assert.equal(openedKeys.length, 0);
	const evidence = await publication.evidence(second);
	assert.deepEqual(evidence, {
		instrument: finalResult.instruments.find(({ id }) => id === second),
		row: expected.instruments.find(({ instrument_id }) => instrument_id === second),
		ranking: expected.rankings.find(({ instrument_id }) => instrument_id === second),
		events: expected.events.filter(({ instrument_id }) => instrument_id === second)
	});
	assert.equal(openedKeys.length, 1);
	assert.ok(expected.rankings.length > 1);
	const indexedOnly = new Proxy(bucket, {
		get(target, property, receiver) {
			assert.notEqual(property, 'get', 'the ranking page must not read R2 for an indexed run');
			return Reflect.get(target, property, receiver);
		}
	});
	assert.equal((await rankings(`date=${session}`, indexedOnly, false)).status, 401);
	const firstRanking = await rankings(`date=${session}&limit=1`, indexedOnly);
	assert.equal(firstRanking.status, 200);
	const page = (await firstRanking.json()) as {
		items: { ranking: (typeof expected.rankings)[number]; instrument: Instrument }[];
		cursor: string;
		meta: { runKey: string };
	};
	assert.equal(page.meta.runKey, final.run.runKey);
	assert.equal(page.items[0].instrument.id, expected.rankings[0].instrument_id);
	assert.deepEqual(page.items[0].ranking, expected.rankings[0]);
	const cursor = encodeURIComponent(page.cursor);
	assert.equal(
		(await rankings(`date=${session}&direction=bear&cursor=${cursor}`, indexedOnly)).status,
		400
	);
	const nextRanking = await rankings(`date=${session}&cursor=${cursor}`, indexedOnly);
	assert.equal(nextRanking.status, 200);
	assert.deepEqual(
		((await nextRanking.json()) as typeof page).items.map(({ ranking }) => ranking),
		expected.rankings.slice(1)
	);
	assert.equal((await rankings(`date=2026-12-08&cursor=${cursor}`, indexedOnly)).status, 400);
	const direction = expected.rankings[0].direction;
	const directional = await rankings(`direction=${direction}`, indexedOnly);
	assert.equal(directional.status, 200);
	assert.deepEqual(
		((await directional.json()) as typeof page).items.map(({ ranking }) => ranking),
		expected.rankings.filter((row) => row.direction === direction)
	);
	const archived = await rankings(
		`date=${session}&cursor=${encodeURIComponent(previousPage.cursor)}`
	);
	assert.equal(archived.status, 200);
	const archivedPage = (await archived.json()) as typeof page;
	assert.equal(archivedPage.meta.runKey, queued.runKey);
	assert.deepEqual(
		archivedPage.items.map(({ ranking }) => ranking),
		published.result.analysis.rankings.slice(1)
	);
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
		finalResult.analysis.events.some(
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

async function compactReceiptFixture(
	session: string,
	failed: boolean,
	withResearchEvidence = false,
	mixedFailureIndex?: number
) {
	const asOf = `${session}T08:30:00.000Z`;
	const digest = 'd'.repeat(64);
	const common = { hash: digest, observedAt: asOf, calendarHash: digest };
	const makeInstrument = (symbol: string, asset: 'stock' | 'index'): Instrument => ({
		id: `jquants:${symbol}`,
		provider: 'jquants',
		symbol,
		asset,
		name: 'Synthetic',
		market: 'JP',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		mic: 'XTKS'
	});
	const benchmark = makeInstrument('TOPIX', 'index');
	const stocks = Array.from({ length: 35 }, (_, i) =>
		makeInstrument(String(20000 + i * 10), 'stock')
	);
	const groups = Array.from({ length: 7 }, (_, i) => stocks.slice(i * 5, (i + 1) * 5));
	const manifest: ChunkedWatchlistManifest = {
		version: 2,
		market: 'JP',
		session,
		asOf,
		strategy: V03_ANALYSIS_CONFIG,
		benchmark: {
			instrument: benchmark,
			ref: { ...common, kind: 'benchmark', instrumentId: benchmark.id }
		},
		requestedInstrumentIds: stocks.map(({ id }) => id),
		exclusions: [],
		parts: groups.map((part) =>
			part.map(({ id }) => ({ ...common, kind: 'stock', instrumentId: id }))
		)
	};
	const artifact = await writeArtifact(bucket, chunkedWatchlistManifestScope, manifest);
	const batch = new AnalysisBatchStore(db, bucket, { source: 'private', scope: 'watchlist' });
	const run = await batch.enqueue({
		market: 'JP',
		sessionDate: session,
		inputManifestHash: artifact.hash,
		manifestKey: artifact.key,
		inputCutoffAt: asOf,
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: manifest.strategy.version,
		eligibleInstrumentIds: manifest.requestedInstrumentIds
	});
	const lease = await batch.claim(run.runKey);
	assert.ok(lease);
	const store = new WatchlistChunkResultStore(db);
	const emptyChunk = prepareV03MarketChunk({ market: 'JP', session, asOf, instruments: [] });
	const noScore = {
		status: 'unscorable',
		score: null,
		grade: null,
		groups: null,
		penalty: null
	} as const;
	for (const [index, instruments] of groups.entries()) {
		const prepared = instruments.map(({ id }, offset): V03PreparedInstrument => {
			const position = index * 5 + offset;
			const proof = withResearchEvidence && position < 7;
			const score = 100 - position;
			return {
				id,
				snapshot: proof
					? {
							instrument_id: id,
							market: 'JP',
							session,
							available_at: asOf,
							price_basis: 'split_adjusted',
							feature_version: OFFLINE_FEATURE_VERSION,
							input_revision: position === 0 ? 'invalid-revision' : `sha256:${digest}`,
							features: { rvol_20: 2 },
							validity: { rvol_20: true },
							unavailable_reasons: {},
							quality_flags: []
						}
					: null,
				eligibility: { status: 'eligible', reason: null, median_turnover: null },
				scores: {
					bull: proof
						? {
								status: 'scored',
								score,
								grade: v03Grade(score, V03_ANALYSIS_CONFIG),
								groups: { trend: 25, momentum: 20, volume: 20, structure: 15, relative: 15 },
								penalty: 0,
								missing: []
							}
						: { ...noScore, missing: [] },
					bear: { ...noScore, missing: [] }
				},
				qualityFlags: [],
				currentRankInput: { relativeStrength: position, returns: null },
				previousRankInput: null,
				triggers: proof ? [{ strategy: 'breakout_20', direction: 'bull' }] : []
			};
		});
		const mixed = index === mixedFailureIndex;
		const partFailures = failed
			? Object.fromEntries(instruments.map(({ id }) => [id, 'feature_input_invalid']))
			: mixed
				? { [instruments[0].id]: 'feature_input_invalid' }
				: {};
		const saved = await writeArtifact(bucket, `private/watchlist/chunks/${run.runKey}/${index}`, {
			version: 1,
			runKey: run.runKey,
			manifestHash: artifact.hash,
			partIndex: index,
			instruments,
			chunk: failed
				? emptyChunk
				: { ...emptyChunk, instruments: mixed ? prepared.slice(1) : prepared },
			historyKey: `untouched-features:${index}`,
			partitions: [],
			failures: partFailures
		});
		assert.equal(
			(await store.save(run.runKey, lease.leaseToken, index, saved.hash, failed || mixed)).status,
			'saved'
		);
	}
	return { artifact, run, lease };
}

test('compacts missing legacy receipt summaries without reopening the full partial run', async () => {
	const date = '2026-12-15';
	const { artifact, run, lease } = await compactReceiptFixture(date, false, false, 2);
	const workspace = new WatchlistAnalysisWorkspace(db, bucket);
	const previous = await workspace.batch.getPublishedReference('JP');
	const body = {
		manifestHash: artifact.hash,
		leaseToken: lease.leaseToken,
		finalization: 'incremental',
		partialSummary: true
	};
	let reads = 0;
	const history = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get') {
				return (key: string) => {
					if (key.includes('/chunks/')) reads++;
					return target.get(key);
				};
			}
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	for (const [completedParts, expectedReads] of [
		[4, 4],
		[7, 3]
	] as const) {
		reads = 0;
		const response = await worker('finish', run.runKey, body, history);
		assert.equal(response.status, 202);
		assert.equal(reads, expectedReads);
		assert.deepEqual(await response.json(), {
			state: 'finalizing',
			phase: 'partial_summary',
			manifestHash: artifact.hash,
			partCount: 7,
			completedParts
		});
		assert.equal((await workspace.batch.getRun(run.runKey))?.status, 'active');
	}
	reads = 0;
	const partial = await worker('finish', run.runKey, body, history);
	assert.equal(partial.status, 200);
	assert.equal(reads, 0);
	const result = (await partial.json()) as AnalysisRun;
	assert.deepEqual(
		{
			status: result.status,
			complete: result.completedCount,
			failed: result.failedCount,
			candidates: result.candidateCount,
			failures: result.failures
		},
		{
			status: 'partial',
			complete: 34,
			failed: 1,
			candidates: 0,
			failures: { 'jquants:20100': 'feature_input_invalid' }
		}
	);
	assert.deepEqual((await workspace.batch.getResult(run.runKey))?.result, {
		format: 'watchlist-partial-v1',
		manifestHash: artifact.hash,
		partCount: 7,
		attempt: 1
	});
	assert.deepEqual(await (await worker('finish', run.runKey, body)).json(), result);
	assert.equal(
		(await workspace.batch.getPublishedReference('JP'))?.run.runKey,
		previous?.run.runKey
	);
	assert.equal(await workspace.batch.getPublishedReference('JP', date), null);
	assert.deepEqual(await capturedSignals(run.runKey), []);
	assert.equal((await workspace.batch.retry(run.runKey))?.status, 'queued');
	await releaseAtRetry(run.runKey);
	const replacement = await workspace.batch.claim(run.runKey);
	assert.ok(replacement);
	const checkpoints = new WatchlistChunkResultStore(db);
	assert.equal(await checkpoints.nextUnfinished(run.runKey, replacement.run.attempts, 7), 2);
	const refs = await checkpoints.list(run.runKey, replacement.run.attempts);
	assert.equal(refs.length, 6);
	assert.ok(refs.every(({ attempt, failed }) => attempt === 1 && !failed));
});

test('publishes the strict research shortlist and opens only its selected ranked part', async () => {
	const date = '2026-09-18';
	const { artifact, run, lease } = await compactReceiptFixture(date, false, true);
	const finish = await worker('finish', run.runKey, {
		leaseToken: lease.leaseToken,
		manifestHash: artifact.hash
	});
	assert.equal(finish.status, 200);
	const workspace = new WatchlistAnalysisWorkspace(db, bucket);
	const original = await workspace.batch.getPublished('JP', date);
	assert.ok(original);
	const originalResult = await reconstructWatchlistPublication(
		db,
		bucket,
		original.run,
		original.result
	);
	const rankedIds = originalResult.analysis.rankings.map(({ instrument_id }) => instrument_id);
	assert.equal(rankedIds.length, 7);
	const ids = rankedIds.slice(1, 6);
	assert.deepEqual(ids, selectPrivateResearchCandidates(original.run, originalResult));
	const opened: string[] = [];
	let failure: 'corrupt' | 'missing' | 'transport' | null = null;
	const corrupt = await writeArtifact(bucket, 'test/compact-evidence', { invalid: true });
	const transport = new Error('temporary local storage failure');
	const boundedBucket = {
		async get(key: string) {
			assert.match(key, /\/ranked-parts\//);
			opened.push(key);
			if (failure === 'transport') throw transport;
			return failure === 'missing' ? null : bucket.get(failure === 'corrupt' ? corrupt.key : key);
		},
		put: bucket.put.bind(bucket)
	};
	const publication = await new WatchlistPublicationReader(db, boundedBucket).open({
		runKey: run.runKey
	});
	assert.deepEqual(publication?.header.researchCandidateIds, ids);
	assert.ok(publication);
	assert.deepEqual(opened, []);
	const review = new PrivateResearchWorkspace(db, boundedBucket);
	await review.setEnabled(true);
	const wanted = ids.at(-1)!;
	await assert.rejects(review.review(run.runKey, rankedIds[0]), { code: 'research_candidate' });
	assert.deepEqual(opened, []);
	const stored = await review.review(run.runKey, wanted, 'ja');
	const expected = buildPrivateResearchInput(original.run, originalResult, wanted);
	assert.ok(expected);
	assert.deepEqual(stored.evidence, expected.evidence);
	assert.equal(opened.length, 1);
	failure = 'corrupt';
	await assert.rejects(publication.evidence(wanted), AnalysisSnapshotIntegrityError);
	failure = 'missing';
	await assert.rejects(publication.evidence(wanted), AnalysisSnapshotIntegrityError);
	failure = 'transport';
	await assert.rejects(publication.evidence(wanted), (cause) => cause === transport);
});

test('finalization reads compact receipts in bounded groups and resolves every part in manifest order', async () => {
	const { artifact, lease } = await compactReceiptFixture('2026-12-10', true);
	let reads = 0;
	let active = 0;
	let peak = 0;
	const counted = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get')
				return async (key: string) => {
					if (!key.includes('/chunks/')) return target.get(key);
					reads++;
					peak = Math.max(peak, ++active);
					try {
						return await target.get(key);
					} finally {
						active--;
					}
				};
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const pipeline = new WatchlistChunkAnalysis(
		db,
		counted,
		new PrivateWatchlistPreparationStore(db, counted)
	);
	const finalized = await pipeline.finalize(lease.run, lease.leaseToken, {
		manifestHash: artifact.hash
	});
	assert.equal(reads, 7);
	assert.ok(peak <= 4, `expected at most four concurrent R2 reads, observed ${peak}`);
	assert.ok('completedInstrumentIds' in finalized);
	assert.equal(finalized.completedInstrumentIds.length, 0);
	assert.equal(Object.keys(finalized.failures ?? {}).length, 35);
	assert.deepEqual(
		finalized.result.historyParts.map(({ partIndex }) => partIndex),
		[0, 1, 2, 3, 4, 5, 6]
	);
});

test('incremental finish advances at most four missing parts and resumes with a replacement lease', async () => {
	const date = '2026-12-11';
	const { artifact, run, lease } = await compactReceiptFixture(date, false);
	const workspace = new WatchlistAnalysisWorkspace(db, bucket);
	const before = (await workspace.batch.getPublished('JP'))?.run.runKey;
	const finish = {
		leaseToken: lease.leaseToken,
		manifestHash: artifact.hash,
		finalization: 'incremental'
	};
	async function progress(
		phase: 'rank_inputs' | 'ranked_shards',
		completedParts: number,
		leaseToken = finish.leaseToken
	) {
		const response = await worker('finish', run.runKey, { ...finish, leaseToken });
		assert.equal(response.status, 202);
		assert.deepEqual(await response.json(), {
			state: 'finalizing',
			phase,
			manifestHash: finish.manifestHash,
			partCount: 7,
			completedParts
		});
		const table = phase === 'rank_inputs' ? 'watchlist_rank_parts' : 'watchlist_ranked_parts';
		assert.equal(
			await db
				.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_key = ?`)
				.bind(run.runKey)
				.first<number>('n'),
			completedParts
		);
		assert.equal((await workspace.batch.getRun(run.runKey))?.status, 'active');
		assert.equal((await workspace.batch.getPublished('JP'))?.run.runKey, before);
		assert.equal(await workspace.batch.getPublished('JP', date), null);
		assert.deepEqual(await capturedSignals(run.runKey), []);
	}
	await progress('rank_inputs', 4);
	await progress('rank_inputs', 7);
	await progress('ranked_shards', 4);
	await db
		.prepare('UPDATE analysis_runs SET lease_expires_at = ? WHERE run_key = ?')
		.bind(expired, run.runKey)
		.run();
	assert.equal((await worker('finish', run.runKey, finish)).status, 409);
	const replacement = await chunkLease(run.runKey);
	assert.equal(replacement.run.attempts, 2);
	assert.notEqual(replacement.leaseToken, lease.leaseToken);
	assert.equal((await nextChunk(run.runKey, replacement.leaseToken)).part, null);
	await progress('ranked_shards', 7, replacement.leaseToken);
	const terminalBucket = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'get') {
				return (key: string) => {
					assert.doesNotMatch(key, /\/(ranked-parts|chunks)\//);
					return target.get(key);
				};
			}
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const complete = await worker(
		'finish',
		run.runKey,
		{
			...finish,
			leaseToken: replacement.leaseToken
		},
		terminalBucket
	);
	assert.equal(complete.status, 200);
	const finished = (await complete.json()) as { completedCount: number };
	assert.equal(finished.completedCount, 35);
	const publication = await workspace.batch.getPublished('JP', date);
	assert.equal(publication?.run.runKey, run.runKey);
	assert.deepEqual(publication.result, {
		format: 'watchlist-indexed-v1',
		manifestHash: artifact.hash,
		partCount: 7
	});
});

test('a same-token completion between finish lookups replays the recorded HTTP response', async (t) => {
	const { artifact, run, lease } = await compactReceiptFixture('2026-12-14', false);
	const finish = { leaseToken: lease.leaseToken, manifestHash: artifact.hash };
	const lookup = AnalysisBatchStore.prototype.getActiveLease;
	let intercept = true;
	let committed: { status: string; runKey: string } | undefined;
	t.mock.method(
		AnalysisBatchStore.prototype,
		'getActiveLease',
		async function (this: AnalysisBatchStore<unknown>, runKey: string, leaseToken: string) {
			if (intercept && runKey === run.runKey && leaseToken === lease.leaseToken) {
				intercept = false;
				const winner = await worker('finish', run.runKey, finish);
				assert.equal(winner.status, 200);
				committed = (await winner.json()) as typeof committed;
			}
			return lookup.call(this, runKey, leaseToken);
		}
	);
	const response = await worker('finish', run.runKey, { ...finish, finalization: 'incremental' });
	assert.equal(committed?.status, 'complete');
	assert.equal(committed?.runKey, run.runKey);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), committed);
});
