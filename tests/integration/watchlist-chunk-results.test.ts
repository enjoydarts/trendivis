import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { WatchlistChunkResultStore } from '../../apps/web/src/lib/server/v03/watchlist-chunk-results.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: D1Database;
let bucket: R2Bucket;
let now = Date.parse('2026-12-07T08:30:00.000Z');
let watchlist: AnalysisBatchStore<{ count: number }>;
let store: WatchlistChunkResultStore;
const firstHash = 'a'.repeat(64);
const secondHash = 'b'.repeat(64);
const thirdHash = 'c'.repeat(64);
const instrumentId = 'jquants:706A0';

function input(revision: string) {
	return {
		market: 'JP' as const,
		sessionDate: '2026-12-07',
		inputManifestHash: revision.repeat(64),
		featureVersion: 'features/1',
		strategyVersion: 'strategies/1',
		eligibleInstrumentIds: [instrumentId]
	};
}

before(async () => {
	const bindings = await runtime.getBindings<{ DB: D1Database; HISTORY: R2Bucket }>();
	db = bindings.DB;
	bucket = bindings.HISTORY;
	for (const filename of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'031_watchlist_chunk_frontiers',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${filename}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			(filename === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	watchlist = new AnalysisBatchStore(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => now,
		leaseMs: 100
	});
	store = new WatchlistChunkResultStore(db, { now: () => now });
});

after(() => runtime.dispose());

test('concurrent conflicting submissions cannot replace the first committed part', async () => {
	const { runKey } = await watchlist.enqueue(input('1'));
	const lease = await watchlist.claim(runKey);
	assert.ok(lease);
	const [first, second, other] = await Promise.all([
		store.save(runKey, lease.leaseToken, 2, firstHash, false),
		store.save(runKey, lease.leaseToken, 2, secondHash, false),
		store.save(runKey, lease.leaseToken, 0, thirdHash, false)
	]);
	assert.deepEqual([first.status, second.status].sort(), ['conflict', 'saved']);
	const committed = await store.get(runKey, 2, 1);
	assert.ok(committed);
	assert.equal(committed.artifactHash, first.status === 'saved' ? firstHash : secondHash);
	const part0 = { partIndex: 0, attempt: 1, artifactHash: thirdHash, failed: false };
	assert.deepEqual(other, { status: 'saved', part: part0 });
	assert.deepEqual(await store.list(runKey, 1), [part0, committed]);
	assert.deepEqual(await store.save(runKey, lease.leaseToken, 2, committed.artifactHash, false), {
		status: 'replayed',
		part: committed
	});
	assert.deepEqual(await store.save(runKey, lease.leaseToken, 2, committed.artifactHash, true), {
		status: 'conflict'
	});
});

test('a replacement lease reuses successful parts and can replace only the prior attempt’s failed parts', async () => {
	const { runKey } = await watchlist.enqueue(input('2'));
	const first = await watchlist.claim(runKey);
	assert.ok(first);
	const successful = { partIndex: 0, attempt: 1, artifactHash: firstHash, failed: false };
	const failed = { partIndex: 1, attempt: 1, artifactHash: secondHash, failed: true };
	assert.deepEqual(await store.save(runKey, first.leaseToken, 0, firstHash, false), {
		status: 'saved',
		part: successful
	});
	assert.deepEqual(await store.save(runKey, first.leaseToken, 1, secondHash, true), {
		status: 'saved',
		part: failed
	});
	assert.deepEqual(await store.list(runKey, 1), [successful, failed]);
	assert.deepEqual(await store.save(runKey, first.leaseToken, 1, thirdHash, false), {
		status: 'conflict'
	});

	now += 100;
	assert.deepEqual(await store.save(runKey, first.leaseToken, 2, firstHash, false), {
		status: 'invalid_lease'
	});
	const next = await watchlist.claim(runKey);
	assert.ok(next);
	assert.equal(next.run.attempts, 2);
	assert.deepEqual(await store.list(runKey, 2), [successful]);
	assert.equal(await store.get(runKey, 1, 2), null);
	assert.deepEqual(await store.save(runKey, first.leaseToken, 0, firstHash, false), {
		status: 'invalid_lease'
	});
	assert.deepEqual(await store.save(runKey, next.leaseToken, 0, firstHash, false), {
		status: 'replayed',
		part: successful
	});
	assert.deepEqual(await store.save(runKey, next.leaseToken, 0, thirdHash, true), {
		status: 'conflict'
	});
	const replacement = { partIndex: 1, attempt: 2, artifactHash: thirdHash, failed: false };
	assert.deepEqual(await store.save(runKey, next.leaseToken, 1, thirdHash, false), {
		status: 'saved',
		part: replacement
	});
	assert.deepEqual(await store.list(runKey, 1), [successful, failed]);
	assert.deepEqual(await store.list(runKey, 2), [successful, replacement]);
	await watchlist.finish(runKey, next.leaseToken, {
		completedInstrumentIds: [instrumentId],
		candidateCount: 0,
		result: { count: 1 }
	});
	assert.deepEqual(await store.list(runKey, 2), [successful, replacement]);
	assert.deepEqual(await store.save(runKey, next.leaseToken, 1, thirdHash, false), {
		status: 'invalid_lease'
	});
});

test('only active watchlist runs may commit validated part references', async () => {
	for (const source of ['fixture', 'private'] as const) {
		const batch = new AnalysisBatchStore(db, bucket, { source, now: () => now });
		const { runKey } = await batch.enqueue(input('3'));
		const lease = await batch.claim(runKey);
		assert.ok(lease);
		assert.deepEqual(await store.save(runKey, lease.leaseToken, 0, firstHash, false), {
			status: 'invalid_lease'
		});
		assert.deepEqual(await store.list(runKey, 1), []);
		await assert.rejects(store.nextUnfinished(runKey, 1, 1), /watchlist run/i);
	}
	const { runKey } = await watchlist.enqueue(input('3'));
	assert.deepEqual(await store.save(runKey, 'missing', 0, firstHash, false), {
		status: 'invalid_lease'
	});
	await assert.rejects(store.list('invalid-key', 1), /run key/i);
	await assert.rejects(store.list(runKey, 0), /attempt/i);
	await assert.rejects(store.get(runKey, -1, 1), /part index/i);
	await assert.rejects(store.save(runKey, 'missing', 0, firstHash.toUpperCase(), false), /hash/i);
	await assert.rejects(store.nextUnfinished('invalid-key', 1, 1), /run key/i);
	await assert.rejects(store.nextUnfinished(runKey, 0, 1), /attempt/i);
	for (const count of [0, 1.5, 801]) {
		await assert.rejects(store.nextUnfinished(runKey, 1, count), /part count/i);
	}
});

test('retrying a partially completed run keeps finished chunks and reopens failed chunks', async () => {
	const otherInstrument = 'jquants:83060';
	const { runKey } = await watchlist.enqueue({
		...input('5'),
		eligibleInstrumentIds: [instrumentId, otherInstrument]
	});
	const first = await watchlist.claim(runKey);
	assert.ok(first);
	await store.save(runKey, first.leaseToken, 0, firstHash, false);
	await store.save(runKey, first.leaseToken, 1, secondHash, true);
	const partial = await watchlist.finish(runKey, first.leaseToken, {
		completedInstrumentIds: [instrumentId],
		candidateCount: 0,
		failures: { [otherInstrument]: 'missing features' },
		result: { count: 1 }
	});
	assert.equal(partial?.status, 'partial');
	assert.ok(partial.retryAfterAt);
	assert.equal((await watchlist.retry(runKey))?.status, 'queued');
	now = Date.parse(partial.retryAfterAt);
	const next = await watchlist.claim(runKey);
	assert.ok(next);
	assert.equal(next.run.attempts, 2);
	assert.deepEqual(await store.list(runKey, 2), [
		{ partIndex: 0, attempt: 1, artifactHash: firstHash, failed: false }
	]);
	assert.equal((await store.save(runKey, next.leaseToken, 1, thirdHash, false)).status, 'saved');
});

test('compares current and microsecond lease expiry timestamps at the exact boundary', async () => {
	const { runKey } = await watchlist.enqueue(input('4'));
	const lease = await watchlist.claim(runKey);
	assert.ok(lease);
	const current = new Date(now).toISOString().slice(0, -1);
	const expiry = db.prepare('UPDATE analysis_runs SET lease_expires_at = ? WHERE run_key = ?');
	await expiry.bind(`${current}000Z`, runKey).run();
	assert.deepEqual(await store.save(runKey, lease.leaseToken, 0, firstHash, false), {
		status: 'invalid_lease'
	});
	await expiry.bind(`${current}001Z`, runKey).run();
	assert.equal((await store.save(runKey, lease.leaseToken, 0, firstHash, false)).status, 'saved');
	await expiry.bind(`${current}Z`, runKey).run();
	assert.deepEqual(await store.save(runKey, lease.leaseToken, 0, firstHash, false), {
		status: 'invalid_lease'
	});
});

test('finds the first gap in sparse results, reusing successes and reopening prior failures', async () => {
	const { runKey } = await watchlist.enqueue({
		...input('6'),
		eligibleInstrumentIds: [instrumentId, 'jquants:83060', 'jquants:11110', 'jquants:22220']
	});
	const lease = await watchlist.claim(runKey);
	assert.ok(lease);
	assert.equal(await store.nextUnfinished(runKey, 1, 4), 0);
	await store.save(runKey, lease.leaseToken, 2, thirdHash, false);
	await store.save(runKey, lease.leaseToken, 1, secondHash, true);
	assert.equal(await store.nextUnfinished(runKey, 1, 4), 0);
	await store.save(runKey, lease.leaseToken, 0, firstHash, false);
	assert.deepEqual(
		await Promise.all([store.nextUnfinished(runKey, 1, 4), store.nextUnfinished(runKey, 1, 4)]),
		[3, 3]
	);
	await store.save(runKey, lease.leaseToken, 3, firstHash, false);
	assert.equal(await store.nextUnfinished(runKey, 1, 4), null);
	now += 100;
	const replacement = await watchlist.claim(runKey);
	assert.ok(replacement);
	assert.equal(replacement.run.attempts, 2);
	await assert.rejects(store.nextUnfinished(runKey, 1, 4), /attempt/i);
	await assert.rejects(store.nextUnfinished(runKey, 2, 3), /part count/i);
	assert.equal(await store.nextUnfinished(runKey, 2, 4), 1);
	await store.save(runKey, replacement.leaseToken, 1, thirdHash, false);
	assert.equal(await store.nextUnfinished(runKey, 2, 4), null);
});

test('walks the maximum persisted frontier without mistaking a covered prefix for completion', async () => {
	const partCount = 800;
	const gap = 397;
	const { runKey } = await watchlist.enqueue({
		...input('7'),
		eligibleInstrumentIds: Array.from(
			{ length: partCount },
			(_, index) => `jquants:${10000 + index}`
		)
	});
	const original = await watchlist.claim(runKey);
	assert.ok(original);
	await db
		.prepare(
			`WITH RECURSIVE parts(part_index) AS (
				SELECT 0
				UNION ALL SELECT part_index + 1 FROM parts WHERE part_index < ?1 - 1
			)
			INSERT INTO watchlist_chunk_results (run_key, part_index, attempt, artifact_sha256, failed)
			SELECT ?2, part_index, 1, ?3, part_index = ?4 FROM parts`
		)
		.bind(partCount, runKey, firstHash, gap)
		.run();
	assert.equal(await store.nextUnfinished(runKey, 1, partCount), null);

	now += 100;
	const replacement = await watchlist.claim(runKey);
	assert.ok(replacement);
	assert.equal(await store.nextUnfinished(runKey, 2, partCount), gap);
	assert.deepEqual(
		(
			await db
				.prepare(
					'SELECT attempt, next_part_index FROM watchlist_chunk_frontiers WHERE run_key = ? ORDER BY attempt'
				)
				.bind(runKey)
				.all()
		).results,
		[
			{ attempt: 1, next_part_index: partCount },
			{ attempt: 2, next_part_index: gap }
		]
	);
	assert.equal(
		(await store.save(runKey, replacement.leaseToken, gap, secondHash, false)).status,
		'saved'
	);
	assert.equal(await store.nextUnfinished(runKey, 2, partCount), null);
	assert.equal(await store.nextUnfinished(runKey, 2, partCount), null);
});
