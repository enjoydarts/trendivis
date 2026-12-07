import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { ANALYSIS_PREFIX, sha256 } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { FixtureRetentionStore } from '../../apps/web/src/lib/server/v03/retention.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});

let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let batch: AnalysisBatchStore<{ candidates: string[] }>;
let store: FixtureRetentionStore;
const inputHash = 'a'.repeat(64);
const rawKey = `analysis-v03/raw/${inputHash}.json.gz`;

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const file of [
		'002_analysis_batch.sql',
		'003_analysis_research.sql',
		'005_analysis_outcomes.sql',
		'006_analysis_retention.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'056_private_analysis_artifact_intents.sql'
	]) {
		const migration = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			(file === '056_private_analysis_artifact_intents.sql'
				? migration.trim().split(/\n\s*\n/)
				: migration.split(/;\s*(?:\r?\n|$)/)
			)
				.filter((sql) => sql.trim())
				.map((sql) => db.prepare(sql))
		);
	}
	batch = new AnalysisBatchStore(db, bucket);
	store = new FixtureRetentionStore(db, bucket);
});

after(() => runtime.dispose());

async function enqueue(sessionDate: string, market: 'JP' | 'US' = 'JP', manifestKey = rawKey) {
	return batch.enqueue({
		market,
		sessionDate,
		inputManifestHash: inputHash,
		featureVersion: 'feature-v1',
		strategyVersion: 'strategy-v1',
		eligibleInstrumentIds: ['010A'],
		manifestKey
	});
}

async function complete(sessionDate: string, market: 'JP' | 'US' = 'JP') {
	const run = await enqueue(sessionDate, market);
	const lease = await batch.claim(run.runKey);
	assert.ok(lease);
	return (await batch.finish(run.runKey, lease.leaseToken, {
		completedInstrumentIds: ['010A'],
		candidateCount: 0,
		result: { candidates: [] }
	}))!;
}

async function writeDerivedArtifact(
	scope: 'features' | 'backtests',
	runKey: string,
	fixture: unknown
) {
	const bytes = new TextEncoder().encode(JSON.stringify(fixture));
	const key = `${ANALYSIS_PREFIX}${scope}/${runKey}/${await sha256(bytes)}.json.gz`;
	const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
	await bucket.put(key, await new Response(compressed).arrayBuffer());
	return key;
}

async function addDerivedRecords(runKey: string, sessionDate: string) {
	const features = await writeDerivedArtifact('features', runKey, { synthetic: true });
	const backtest = await writeDerivedArtifact('backtests', runKey, { outcomes: [] });
	await db.batch([
		db
			.prepare(
				`INSERT INTO analysis_research (review_key, run_key, market, instrument_id,
			session_date, strategy_version, input_hash, research_day, model_id, prompt_version,
			status, created_at) VALUES (?, ?, 'JP', '010A', ?, 'test-v1', ?, ?, 'mock', 'mock-v1',
			'complete', '2026-12-06T00:00:00Z')`
			)
			.bind(runKey, runKey, sessionDate, inputHash, sessionDate),
		db
			.prepare(
				`INSERT INTO analysis_backtests (id, run_key, as_of, configuration_json, artifact_key,
			created_at) VALUES (?, ?, '2026-12-06T00:00:00Z', '{}', ?, '2026-12-06T00:00:00Z')`
			)
			.bind(runKey, runKey, backtest)
	]);
	return { features, backtest };
}

test('preview is read-only and purge restores the previous published run and preserves shared artifacts', async () => {
	const prior = await complete('2026-12-01');
	const target = await complete('2026-12-02');
	const currentFiles = await addDerivedRecords(target.runKey, target.sessionDate);
	const priorFiles = await addDerivedRecords(prior.runKey, prior.sessionDate);
	const partitionsKey = `analysis-v03/normalized/JP/2026/12/${inputHash}.parquet`;
	const misleadingKey = `analysis-v03/features/${target.runKey}/unrecognized.txt`;
	await bucket.put(rawKey, 'synthetic raw');
	await bucket.put(partitionsKey, 'synthetic normalized partition');
	await bucket.put(misleadingKey, 'unrecognized payload');
	const previewOnly = new FixtureRetentionStore(db, {
		list: async () => {
			throw new Error('Preview cannot access R2');
		},
		delete: async () => {
			throw new Error('Preview cannot access R2');
		}
	});
	const preview = await previewOnly.preview(target.runKey);
	assert.equal(preview?.canPurge, true);
	assert.equal(preview.wasPublished, true);
	assert.equal(preview.researchCount, 1);
	assert.equal(preview.backtestCount, 1);
	assert.equal(preview.snapshotReferences, 1);
	assert.equal(preview.confirmation, `PURGE ${target.runKey}`);
	assert.equal(await batch.getRun(target.runKey).then((run) => run?.status), 'complete');
	await assert.rejects(store.purge(target.runKey, `PURGE ${prior.runKey}`), {
		code: 'invalid_confirmation'
	});
	assert.equal((await batch.getPublished('JP'))?.run.runKey, target.runKey);

	const removed = await store.purge(target.runKey, preview.confirmation);
	assert.equal(removed.status, 'complete');
	assert.deepEqual(removed.retainedArtifactKinds, ['raw_manifest', 'normalized_parquet']);
	assert.equal(await batch.getRun(target.runKey), null);
	await assert.rejects(enqueue(target.sessionDate), /fixture_run_purged/);
	await assert.rejects(
		db.prepare('INSERT INTO analysis_research (run_key) VALUES (?)').bind(target.runKey).run(),
		/fixture_run_purged/
	);
	await assert.rejects(
		db.prepare('INSERT INTO analysis_backtests (run_key) VALUES (?)').bind(target.runKey).run(),
		/fixture_run_purged/
	);
	assert.equal((await batch.getPublished('JP'))?.run.runKey, prior.runKey);
	assert.equal(await batch.getPublished('JP', target.sessionDate), null);
	assert.equal((await store.preview(target.runKey))?.purgeState, 'complete');
	const research = await db.prepare('SELECT run_key FROM analysis_research ORDER BY run_key').all();
	const backtests = await db
		.prepare('SELECT run_key FROM analysis_backtests ORDER BY run_key')
		.all();
	assert.deepEqual(research.results, [{ run_key: prior.runKey }]);
	assert.deepEqual(backtests.results, [{ run_key: prior.runKey }]);
	assert.equal(await bucket.head(currentFiles.features), null);
	assert.equal(await bucket.head(currentFiles.backtest), null);
	assert.equal(
		(await bucket.list({ prefix: `analysis/v1/staged/JP/${target.sessionDate}/${target.runKey}/` }))
			.objects.length,
		0
	);
	for (const key of [
		rawKey,
		partitionsKey,
		priorFiles.features,
		priorFiles.backtest,
		misleadingKey
	]) {
		assert.ok(await bucket.head(key));
	}
	assert.deepEqual(await store.purge(target.runKey, preview.confirmation), removed);
});

test('database removal is durable and the same confirmation resumes R2 cleanup', async () => {
	const target = await complete('2026-12-03', 'US');
	const features = await writeDerivedArtifact('features', target.runKey, { synthetic: true });
	const confirmation = `PURGE ${target.runKey}`;
	const failedBucket = new FixtureRetentionStore(db, {
		list: (options) => bucket.list(options),
		delete: async () => {
			throw new Error('temporary R2 error');
		}
	});
	await assert.rejects(failedBucket.purge(target.runKey, confirmation), {
		code: 'cleanup_pending'
	});
	assert.equal(await batch.getPublished('US'), null);
	assert.equal(await batch.getRun(target.runKey), null);
	assert.ok(await bucket.head(features));
	assert.equal((await store.preview(target.runKey))?.purgeState, 'pending');
	await store.purge(target.runKey, confirmation);
	assert.equal(await bucket.head(features), null);
	assert.equal((await store.preview(target.runKey))?.purgeState, 'complete');

	const spilled = await writeDerivedArtifact('features', target.runKey, { staleWorker: true });
	await store.purge(target.runKey, confirmation);
	assert.equal(await bucket.head(spilled), null);
});

test('rejects queued or active runs and raw key or non-fixture targets', async () => {
	const pending = await enqueue('2026-12-04');
	const confirmation = `PURGE ${pending.runKey}`;
	assert.equal((await store.preview(pending.runKey))?.canPurge, false);
	await assert.rejects(store.purge(pending.runKey, confirmation), { code: 'run_not_terminal' });
	const lease = await batch.claim(pending.runKey);
	assert.ok(lease);
	await assert.rejects(store.purge(pending.runKey, confirmation), { code: 'run_not_terminal' });
	await batch.fail(pending.runKey, lease.leaseToken, 'synthetic failure');
	assert.equal((await store.purge(pending.runKey, confirmation)).status, 'complete');

	const custom = await enqueue('2026-12-05', 'JP', 'bars/provider/business-record');
	const customLease = await batch.claim(custom.runKey);
	assert.ok(customLease);
	await batch.fail(custom.runKey, customLease.leaseToken, 'non-fixture failure');
	await assert.rejects(store.purge(custom.runKey, `PURGE ${custom.runKey}`), {
		code: 'not_fixture_run'
	});
	await assert.rejects(store.purge(rawKey, `PURGE ${rawKey}`), { code: 'invalid_run_key' });
	assert.equal((await batch.getRun(custom.runKey))?.status, 'failed');
});

test('purges all pages of run-owned objects for a partial run', async () => {
	const target = await enqueue('2026-12-06', 'US');
	const lease = await batch.claim(target.runKey);
	assert.ok(lease);
	const partial = await batch.finish(target.runKey, lease.leaseToken, {
		completedInstrumentIds: [],
		candidateCount: 0,
		result: { candidates: [] }
	});
	assert.equal(partial?.status, 'partial');
	const prefix = `${ANALYSIS_PREFIX}features/${target.runKey}/`;
	await Promise.all(
		Array.from({ length: 105 }, (_, index) =>
			bucket.put(`${prefix}${index.toString(16).padStart(64, '0')}.json.gz`, 'synthetic')
		)
	);
	assert.equal((await bucket.list({ prefix, limit: 100 })).truncated, true);
	await store.purge(target.runKey, `PURGE ${target.runKey}`);
	assert.equal((await bucket.list({ prefix })).objects.length, 0);
});

test('fixture purge preserves private snapshots and falls back only to fixture publications', async () => {
	const fallback = await complete('2026-12-07');
	const target = await complete('2026-12-09');
	const scoped = new AnalysisBatchStore<{ candidates: string[] }>(db, bucket, {
		source: 'private'
	});
	const watchlist = new AnalysisBatchStore<{ candidates: string[] }>(db, bucket, {
		source: 'private',
		scope: 'watchlist'
	});
	const input = {
		market: 'JP' as const,
		sessionDate: '2026-12-08',
		inputManifestHash: inputHash,
		featureVersion: 'feature-v1',
		strategyVersion: 'strategy-v1',
		eligibleInstrumentIds: ['010A'],
		manifestKey: rawKey
	};
	const privateRuns = await Promise.all(
		[scoped, watchlist].map(async (privateBatch) => {
			const live = await privateBatch.enqueue(input);
			const lease = await privateBatch.claim(live.runKey);
			assert.ok(lease);
			await privateBatch.finish(live.runKey, lease.leaseToken, {
				completedInstrumentIds: ['010A'],
				candidateCount: 1,
				result: { candidates: ['010A'] }
			});
			assert.equal(await store.preview(live.runKey), null);
			await assert.rejects(store.purge(live.runKey, `PURGE ${live.runKey}`), {
				code: 'run_not_found'
			});
			return { privateBatch, live };
		})
	);
	await store.purge(target.runKey, `PURGE ${target.runKey}`);
	assert.equal((await batch.getPublished('JP'))?.run.runKey, fallback.runKey);
	for (const { privateBatch, live } of privateRuns) {
		assert.equal((await privateBatch.getPublished('JP'))?.run.runKey, live.runKey);
		assert.deepEqual((await privateBatch.getResult(live.runKey))?.result, { candidates: ['010A'] });
	}
});
