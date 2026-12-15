import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Bar, FeatureSnapshot, Instrument } from '@trendivis/contracts';
import { createJQuantsProvider, exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { readArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { OFFLINE_FEATURE_VERSION } from '../../apps/web/src/lib/server/v03/fixture.ts';
import { PrivateAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import { AnalysisWorkspace } from '../../apps/web/src/lib/server/v03/workspace.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const session = '2026-12-07';
const observedAt = `${session}T08:30:00.000Z`;
const benchmarkObservedAt = `${session}T08:45:00.000Z`;
const cutoff = `${session}T09:00:00.000Z`;
const instrument: Instrument = {
	id: 'jquants:706A0',
	provider: 'jquants',
	symbol: '706A0',
	name: 'Synthetic Industries',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};
const featureColumns = [
	'sma_5',
	'sma_20',
	'sma_25',
	'sma_50',
	'sma_75',
	'sma_200',
	'ema_12',
	'ema_26',
	'ema_50',
	'rsi_14',
	'macd_line',
	'macd_signal',
	'macd_hist',
	'adx_14',
	'di_plus_14',
	'di_minus_14',
	'supertrend',
	'stoch_k',
	'stoch_d',
	'bb_upper',
	'bb_mid',
	'bb_lower',
	'bb_width',
	'atr_14',
	'atr_pct',
	'obv',
	'mfi_14',
	'rvol_20',
	'donchian_high_20',
	'donchian_low_20',
	'donchian_high_55',
	'donchian_low_55',
	'high_252',
	'low_252',
	'roc_5',
	'roc_20',
	'roc_60',
	'return_20_pct',
	'return_60_pct',
	'relative_strength_20',
	'relative_strength_60',
	'max_drawdown_60',
	'max_drawdown_252'
];

let db: D1Database;
let bucket: R2Bucket;

before(async () => {
	const bindings = await runtime.getBindings<{ DB: D1Database; HISTORY: R2Bucket }>();
	db = bindings.DB;
	bucket = bindings.HISTORY;
	for (const filename of [
		'002_analysis_batch.sql',
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'056_private_analysis_artifact_intents.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${filename}`, import.meta.url), 'utf8');
		await db.batch(
			(filename === '056_private_analysis_artifact_intents.sql'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	const calendar = exchangeSessions('JP', '2025-01-01', session);
	assert.ok(calendar);
	const market = new MarketImportStore(db, bucket);
	const schedule = calendar.slice(-301);
	const bars = schedule.map(({ date }, index): Bar => {
		const split = date === session;
		const close = split ? 100 : 200;
		return {
			session: date,
			open: close,
			high: close + 2,
			low: close - 2,
			close,
			volume: 500_000,
			volumeBasis: 'raw',
			adjustedClose: null,
			adjustment: split ? { kind: 'split', factor: 0.5 } : { kind: 'none', factor: 1 },
			availableAt: observedAt,
			basis: 'raw',
			revision: `synthetic-${index}`
		};
	});
	assert.equal(
		(
			await market.save({
				instrument,
				bars,
				from: bars[0].session,
				to: session,
				requests: 1,
				observedAt
			})
		).stored,
		301
	);

	let observation = observedAt;
	const topix = createJQuantsProvider({
		apiKey: 'synthetic-only',
		now: () => new Date(observation),
		fetch: async (input) => {
			const url = new URL(String(input));
			assert.equal(url.pathname, '/v2/indices/bars/daily/topix');
			const rows = schedule.map(({ date }, index) => {
				const close = 1000 + index;
				return { Date: date, O: close, H: close + 2, L: close - 2, C: close };
			});
			if (url.searchParams.get('pagination_key') === 'final-session') {
				observation = benchmarkObservedAt;
				return Response.json({ data: rows.slice(-1) });
			}
			return Response.json({ data: rows.slice(0, -1), pagination_key: 'final-session' });
		}
	});
	const benchmark = await topix.instrument('TOPIX', session);
	assert.ok(benchmark);
	const benchmarkBars = await topix.bars(benchmark, schedule[0].date, session);
	for (const batch of [benchmarkBars.slice(0, -1), benchmarkBars.slice(-1)]) {
		const latest = batch.at(-1);
		assert.ok(latest);
		assert.equal(
			(
				await market.save({
					instrument: benchmark,
					bars: batch,
					from: batch[0].session,
					to: latest.session,
					requests: 1,
					observedAt: latest.availableAt
				})
			).stored,
			batch.length
		);
	}
});

after(() => runtime.dispose());

function syntheticFeatures(
	sessions: readonly string[],
	finalObservation = observedAt
): FeatureSnapshot[] {
	return sessions.map((date) => ({
		instrument_id: instrument.id,
		market: 'JP',
		session: date,
		available_at: date === session ? finalObservation : observedAt,
		feature_version: OFFLINE_FEATURE_VERSION,
		input_revision: `sha256:${'0'.repeat(64)}`,
		price_basis: 'split_adjusted',
		features: Object.fromEntries(featureColumns.map((column) => [column, null])),
		validity: Object.fromEntries(featureColumns.map((column) => [column, false])),
		unavailable_reasons: Object.fromEntries(
			featureColumns.map((column) => [column, 'window_unavailable'])
		),
		quality_flags: []
	}));
}

function partitionEnvelopes(sessions: readonly string[]) {
	const months = new Map<string, number>();
	for (const date of sessions) {
		const month = date.slice(0, 7);
		months.set(month, (months.get(month) ?? 0) + 1);
	}
	// The worker protocol checks framing here. Parquet encoding is covered in the engine tests.
	return [...months].map(([month, rows]) => ({ month, rows, data: btoa('PAR1testPAR1') }));
}

test('runs a private analysis against confirmed split-adjusted history without publishing to fixtures', async () => {
	const workspace = new PrivateAnalysisWorkspace(db, bucket);
	const fixtures = new AnalysisWorkspace(db, bucket);
	const run = await workspace.enqueue(instrument.id, session, cutoff);
	assert.deepEqual(await workspace.enqueue(instrument.id, session, cutoff), run);
	assert.equal(run.status, 'queued');
	assert.deepEqual(run.eligibleInstrumentIds, [instrument.id]);
	assert.match(run.manifestKey ?? '', /^analysis-v03\/private\/raw\/[a-f0-9]{64}\.json\.gz$/);
	const lease = await workspace.batch.claim(run.runKey);
	assert.ok(lease);
	await assert.rejects(workspace.inputForLease(run.runKey, 'wrong-token'), {
		status: 409,
		code: 'invalid_lease'
	});

	const { manifestHash, input } = await workspace.inputForLease(run.runKey, lease.leaseToken);
	assert.equal(manifestHash, run.inputManifestHash);
	assert.equal(Date.parse(input.as_of), Date.parse(observedAt));
	assert.equal(input.calendar.length, 301);
	assert.equal(input.instruments[0].bars.length, 301);
	assert.equal(input.instruments[0].bars[0].close, 100);
	assert.equal(input.instruments[0].bars[0].volume_raw, 500_000);
	assert.equal(input.instruments[0].bars.at(-1)?.session, session);

	const sessions = input.calendar.map(({ date }) => date);
	const snapshots = syntheticFeatures(sessions);
	const result = {
		manifestHash,
		snapshots: { [instrument.id]: snapshots },
		failures: {},
		partitions: partitionEnvelopes(sessions)
	};
	await assert.rejects(
		workspace.complete(run.runKey, lease.leaseToken, { ...result, manifestHash: 'f'.repeat(64) }),
		{ status: 422, code: 'invalid_manifest' }
	);
	for (const invalid of [{ available_at: `${session}T08:00:00.000Z` }, { price_basis: 'raw' }]) {
		await assert.rejects(
			workspace.complete(run.runKey, lease.leaseToken, {
				...result,
				snapshots: { [instrument.id]: [{ ...snapshots[0], ...invalid }, ...snapshots.slice(1)] }
			}),
			{ status: 422, code: 'invalid_features' }
		);
	}
	assert.equal(await workspace.batch.getPublished('JP'), null);
	const completed = await workspace.complete(run.runKey, lease.leaseToken, result);
	assert.equal(completed.status, 'complete');
	assert.equal(completed.completedCount, 1);
	assert.deepEqual(await workspace.complete(run.runKey, lease.leaseToken, result), completed);
	await assert.rejects(workspace.inputForLease(run.runKey, lease.leaseToken), {
		status: 409,
		code: 'invalid_lease'
	});

	const publication = await workspace.batch.getPublished('JP', session);
	assert.equal(publication?.run.runKey, run.runKey);
	const intents = await db
		.prepare(
			`SELECT artifact_key, settled_at FROM private_analysis_artifact_intents
		WHERE run_key = ? ORDER BY artifact_key`
		)
		.bind(run.runKey)
		.all<{ artifact_key: string; settled_at: string | null }>();
	assert.equal(intents.results.length, 2);
	assert.ok(intents.results.every(({ settled_at }) => settled_at !== null));
	assert.match(intents.results[0].artifact_key, /analysis-v03\/private\/features\//);
	assert.match(intents.results[1].artifact_key, /analysis\/v1\/private\/staged\//);
	assert.deepEqual(publication.result.instrument, instrument);
	assert.equal(publication.result.analysis.session, session);
	assert.match(
		publication.result.historyKey,
		new RegExp(`^analysis-v03/private/features/${run.runKey}/[a-f0-9]{64}\\.json\\.gz$`)
	);
	assert.deepEqual(await readArtifact(bucket, publication.result.historyKey), result.snapshots);
	assert.equal(
		publication.result.partitions.reduce((total, part) => total + part.rows, 0),
		301
	);
	for (const { key } of publication.result.partitions) {
		assert.match(key, /^analysis-v03\/private\/normalized\/JP\//);
		assert.ok(await bucket.head(key));
	}
	assert.equal((await bucket.list({ prefix: 'analysis/v1/private/staged/' })).objects.length, 1);
	assert.deepEqual(await fixtures.batch.listRuns(), []);
	assert.equal(await fixtures.batch.getResult(run.runKey), null);
	assert.equal(await fixtures.batch.getPublished('JP'), null);
	assert.equal(await fixtures.batch.getPublished('JP', session), null);
});

test('publishes a private TOPIX comparison only after the aligned benchmark was observed', async () => {
	const workspace = new PrivateAnalysisWorkspace(db, bucket);
	const fixtures = new AnalysisWorkspace(db, bucket);
	const benchmarkId = 'jquants:TOPIX';
	await assert.rejects(
		workspace.enqueue(instrument.id, session, `${session}T08:40:00.000Z`, benchmarkId),
		{ status: 409, code: 'private_analysis_benchmark_not_ready' }
	);

	const stockOnly = await workspace.enqueue(instrument.id, session, cutoff);
	const run = await workspace.enqueue(instrument.id, session, cutoff, benchmarkId);
	assert.notEqual(run.runKey, stockOnly.runKey);
	assert.deepEqual(await workspace.enqueue(instrument.id, session, cutoff, benchmarkId), run);
	assert.deepEqual(run.eligibleInstrumentIds, [instrument.id]);
	assert.equal(Date.parse(run.inputCutoffAt), Date.parse(benchmarkObservedAt));

	const lease = await workspace.batch.claim(run.runKey);
	assert.ok(lease);
	const { manifestHash, input } = await workspace.inputForLease(run.runKey, lease.leaseToken);
	const sessions = input.calendar.map(({ date }) => date);
	assert.equal(sessions.length, 301);
	assert.deepEqual(
		input.instruments[0].bars.map(({ session }) => session),
		sessions
	);
	const benchmarkBars = input.benchmark_bars;
	assert.ok(benchmarkBars);
	assert.deepEqual(
		benchmarkBars.map(({ session }) => session),
		sessions
	);
	assert.equal(input.as_of, benchmarkObservedAt);
	assert.equal(input.instruments[0].bars.at(-1)?.available_at, observedAt);
	assert.equal(benchmarkBars[0].available_at, observedAt);
	assert.partialDeepStrictEqual(benchmarkBars.at(-1), {
		instrument_id: benchmarkId,
		available_at: benchmarkObservedAt,
		close: 1300,
		currency: 'JPY',
		adjustment_policy: 'raw',
		volume_raw: null
	});

	const snapshots = syntheticFeatures(sessions, benchmarkObservedAt);
	const result = {
		manifestHash,
		snapshots: { [instrument.id]: snapshots },
		failures: {},
		partitions: partitionEnvelopes(sessions)
	};
	await assert.rejects(
		workspace.complete(run.runKey, lease.leaseToken, {
			...result,
			snapshots: { [instrument.id]: syntheticFeatures(sessions) }
		}),
		{ status: 422, code: 'invalid_features' }
	);
	const completed = await workspace.complete(run.runKey, lease.leaseToken, result);
	assert.equal(completed.status, 'complete');
	const publication = await workspace.batch.getPublished('JP', session);
	assert.equal(publication?.run.runKey, run.runKey);
	assert.partialDeepStrictEqual(publication.result.benchmark, {
		id: benchmarkId,
		provider: 'jquants',
		symbol: 'TOPIX',
		asset: 'index'
	});
	assert.deepEqual(await readArtifact(bucket, publication.result.historyKey), result.snapshots);
	assert.equal(await fixtures.batch.getResult(run.runKey), null);
	assert.equal(await fixtures.batch.getPublished('JP', session), null);
});
