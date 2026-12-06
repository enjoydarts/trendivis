import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	AnalysisBatchStore,
	type AnalysisBatchInput
} from '../../apps/web/src/lib/server/v03/batch.ts';

type Snapshot = { rankings: string[] };
const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let store: AnalysisBatchStore<Snapshot>;
let now = Date.parse('2026-12-01T00:00:00Z');

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	const migration = await readFile(
		new URL('../../migrations/002_analysis_batch.sql', import.meta.url),
		'utf8'
	);
	await db.batch(
		migration
			.split(';')
			.filter((sql) => sql.trim())
			.map((sql) => db.prepare(sql))
	);
	store = new AnalysisBatchStore(db, bucket, {
		now: () => now,
		leaseMs: 100,
		retryBaseMs: 20,
		random: () => 0
	});
});

after(async () => {
	await runtime.dispose();
});

function input(sessionDate: string, revision: string, market: AnalysisBatchInput['market'] = 'JP') {
	return {
		market,
		sessionDate,
		inputManifestHash: revision.repeat(64),
		featureVersion: 'features/1',
		strategyVersion: 'strategies/1',
		eligibleInstrumentIds: ['0101', '100A'],
		manifestKey: `input/${market}/${sessionDate}/${revision}`
	};
}

function snapshot(completedInstrumentIds = ['0101', '100A'], rankings: string[] = []) {
	return {
		completedInstrumentIds,
		candidateCount: rankings.length,
		result: { rankings }
	};
}

test('the same input enqueues once and only one concurrent worker can claim it', async () => {
	const manifest = {
		...input('2026-12-01', 'a'),
		inputCutoffAt: '2026-12-01T00:00:00Z'
	};
	const [first, second] = await Promise.all([
		store.enqueue(manifest),
		store.enqueue({
			...manifest,
			inputCutoffAt: '2026-12-01T00:00:00.000000+00:00',
			eligibleInstrumentIds: ['100A', '0101']
		})
	]);
	assert.deepEqual(first, second);
	assert.equal(first.status, 'queued');
	assert.equal(first.manifestKey, manifest.manifestKey);
	assert.equal(first.eligibleCount, 2);
	await assert.rejects(store.enqueue({ ...manifest, eligibleInstrumentIds: ['0101'] }), /scope/i);
	const otherVersion = await store.enqueue({ ...manifest, featureVersion: 'features/2' });
	assert.notEqual(otherVersion.runKey, first.runKey);

	const claims = await Promise.all([store.claim(first.runKey), store.claim(first.runKey)]);
	assert.equal(claims.filter(Boolean).length, 1);
	const claim = claims.find(Boolean);
	assert.ok(claim);
	assert.equal(claim.run.attempts, 1);
	assert.equal(claim.run.status, 'active');
	assert.equal(await store.getPublished('JP'), null);

	const [finished, duplicate] = await Promise.all([
		store.finish(first.runKey, claim.leaseToken, snapshot()),
		store.finish(first.runKey, claim.leaseToken, snapshot())
	]);
	assert.deepEqual(finished, duplicate);
	assert.equal(finished?.status, 'complete');
	assert.equal(finished.candidateCount, 0);
	assert.equal(finished.completedCount, 2);
	assert.equal(await store.retry(first.runKey), null);
	assert.equal(await store.claim(first.runKey), null);
	assert.deepEqual(await store.enqueue(manifest), finished);
	assert.equal((await bucket.list({ prefix: 'analysis/v1/staged/' })).objects.length, 1);
	assert.deepEqual((await store.getPublished('JP'))?.result, { rankings: [] });
});

test('a lease can heartbeat, then be recovered after expiration without allowing a stale writer', async () => {
	const run = await store.enqueue(input('2026-12-01', 'b', 'US'));
	const first = await store.claim(run.runKey);
	assert.ok(first);
	now += 50;
	assert.equal(await store.heartbeat(run.runKey, 'invalid'), null);
	const expiration = await store.heartbeat(run.runKey, first.leaseToken);
	assert.equal(expiration, new Date(now + 100).toISOString());
	now += 50;
	assert.equal(await store.claim(run.runKey), null);
	now += 50;
	assert.equal(await store.heartbeat(run.runKey, first.leaseToken), null);
	const second = await store.claim(run.runKey);
	assert.ok(second);
	assert.notEqual(first.leaseToken, second.leaseToken);
	assert.equal(second.run.attempts, 2);
	assert.equal(await store.finish(run.runKey, first.leaseToken, snapshot()), null);
	assert.equal(await store.fail(run.runKey, first.leaseToken, 'late error'), null);
	assert.equal(await store.getPublished('US'), null);
	assert.equal((await store.finish(run.runKey, second.leaseToken, snapshot()))?.status, 'complete');
});

test('partial and terminal failures preserve the last JP publication and mark it stale', async () => {
	const run = await store.enqueue(input('2026-12-02', 'c'));
	const claim = await store.claim(run.runKey);
	assert.ok(claim);
	await assert.rejects(
		store.finish(run.runKey, claim.leaseToken, snapshot(['0101', 'outside'])),
		/scope/i
	);
	await assert.rejects(
		store.finish(run.runKey, claim.leaseToken, snapshot(['0101', '0101'])),
		/duplicate/i
	);
	const partial = await store.finish(run.runKey, claim.leaseToken, {
		...snapshot(['0101'], ['0101']),
		failures: { '100A': 'no final bar' }
	});
	assert.equal(partial?.status, 'partial');
	assert.equal(partial.completedCount, 1);
	assert.equal(partial.failedCount, 1);
	assert.deepEqual(partial.failures, { '100A': 'no final bar' });
	assert.deepEqual((await store.getResult(run.runKey))?.result, { rankings: ['0101'] });
	assert.equal((await store.getPublished('JP'))?.stale, true);
	assert.equal((await store.getPublished('JP'))?.run.sessionDate, '2026-12-01');
	assert.equal(await store.getPublished('JP', '2026-12-02'), null);
	assert.equal((await store.getPublished('US'))?.stale, false);

	const newer = await store.enqueue(input('2026-12-03', 'd'));
	const broken = await store.claim(newer.runKey);
	assert.ok(broken);
	const failed = await store.fail(newer.runKey, broken.leaseToken, 'invalid manifest', {
		retryable: false
	});
	assert.equal(failed?.status, 'failed');
	assert.equal(failed.error, 'invalid manifest');
	assert.equal(await store.retry(newer.runKey), null);
	assert.equal((await store.getPublished('JP'))?.run.sessionDate, '2026-12-01');
});

test('past sessions publish by date without rolling back the market or a newer correction', async () => {
	const current = await store.enqueue({
		...input('2026-12-04', 'e'),
		inputCutoffAt: '2026-12-04T23:00:00.000002Z'
	});
	const currentClaim = await store.claim(current.runKey);
	assert.ok(currentClaim);
	await store.finish(current.runKey, currentClaim.leaseToken, snapshot());

	for (const olderInput of [
		{ ...input('2026-12-04', 'f'), inputCutoffAt: '2026-12-04T23:00:00.000001Z' },
		{ ...input('2026-12-03', '1'), inputCutoffAt: '2026-12-05T00:00:00Z' }
	]) {
		const older = await store.enqueue(olderInput);
		const claim = await store.claim(older.runKey);
		assert.ok(claim);
		const completed = await store.finish(older.runKey, claim.leaseToken, snapshot());
		assert.equal(completed?.status, 'complete');
		assert.equal(completed.publishedAt, completed.finishedAt);
		assert.ok(await store.getResult(older.runKey));
		assert.equal((await store.getPublished('JP'))?.run.runKey, current.runKey);
		assert.equal(
			(await store.getPublished('JP', older.sessionDate))?.run.runKey,
			older.sessionDate === current.sessionDate ? current.runKey : older.runKey
		);
	}

	const correction = await store.enqueue({
		...input('2026-12-04', '2'),
		inputCutoffAt: '2026-12-04T23:00:00.000003Z'
	});
	const claim = await store.claim(correction.runKey);
	assert.ok(claim);
	await store.finish(correction.runKey, claim.leaseToken, snapshot(undefined, ['100A']));
	const published = await store.getPublished('JP');
	assert.equal(published?.run.runKey, correction.runKey);
	assert.equal(published.stale, false);
	assert.deepEqual(published.result, { rankings: ['100A'] });
	assert.equal((await store.getPublished('JP', '2026-12-04'))?.run.runKey, correction.runKey);
	assert.equal((await store.getPublished('JP', '2026-12-01'))?.run.sessionDate, '2026-12-01');
	assert.deepEqual(
		(await store.listRuns('JP', 1)).map(({ runKey }) => runKey),
		[correction.runKey]
	);
});

test('migration publishes previously completed backfills by date without changing the latest pointer', async () => {
	const latest = await store.enqueue(input('2026-12-03', '8', 'US'));
	const latestClaim = await store.claim(latest.runKey);
	assert.ok(latestClaim);
	await store.finish(latest.runKey, latestClaim.leaseToken, snapshot());
	const backfill = await store.enqueue(input('2026-11-30', '7', 'US'));
	const claim = await store.claim(backfill.runKey);
	assert.ok(claim);
	const completed = await store.finish(backfill.runKey, claim.leaseToken, snapshot());
	assert.ok(completed?.finishedAt);
	await db
		.prepare('UPDATE analysis_runs SET published_at = NULL WHERE run_key = ?')
		.bind(backfill.runKey)
		.run();
	assert.equal(await store.getPublished('US', backfill.sessionDate), null);

	const migration = await readFile(
		new URL('../../migrations/007_analysis_historical_publication.sql', import.meta.url),
		'utf8'
	);
	await db.prepare(migration).run();
	assert.equal(
		(await store.getPublished('US', backfill.sessionDate))?.publishedAt,
		completed.finishedAt
	);
	assert.equal((await store.getPublished('US'))?.run.runKey, latest.runKey);
});

test('retry respects persisted backoff and a three-attempt limit', async () => {
	const run = await store.enqueue(input('2026-12-02', '3', 'US'));
	for (const waitMs of [10, 20]) {
		const claimed = await store.claim(run.runKey);
		assert.ok(claimed);
		const failure = await store.fail(run.runKey, claimed.leaseToken, 'transient');
		assert.equal(failure?.retryAfterAt, new Date(now + waitMs).toISOString());
		assert.equal((await store.retry(run.runKey))?.status, 'queued');
		assert.equal(await store.claim(run.runKey), null);
		now += waitMs;
	}
	const last = await store.claim(run.runKey);
	assert.ok(last);
	assert.equal(last.run.attempts, 3);
	now += 100;
	assert.equal(await store.claim(run.runKey), null);
	assert.equal((await store.getRun(run.runKey))?.status, 'failed');
	assert.equal(await store.retry(run.runKey), null);
});

test('concurrent failure reports resolve to a single terminal result', async () => {
	const run = await store.enqueue(input('2026-12-03', '5', 'US'));
	const claim = await store.claim(run.runKey);
	assert.ok(claim);
	const [first, second] = await Promise.all([
		store.fail(run.runKey, claim.leaseToken, 'first failure'),
		store.fail(run.runKey, claim.leaseToken, 'duplicate delivery')
	]);
	assert.equal(first?.status, 'failed');
	assert.deepEqual(first, second);
	await store.retry(run.runKey);
	assert.equal(await store.fail(run.runKey, claim.leaseToken, 'obsolete delivery'), null);
});

test('a result staged after lease expiry is published only after a valid worker completes', async () => {
	const stageDuringExpiry = new AnalysisBatchStore<Snapshot>(
		db,
		{
			get: (key) => bucket.get(key),
			put: async (key, bytes, options) => {
				const saved = await bucket.put(key, bytes, options);
				now += 100;
				return saved;
			}
		},
		{ now: () => now, leaseMs: 100 }
	);
	const run = await store.enqueue(input('2026-12-04', '6', 'US'));
	const claim = await store.claim(run.runKey);
	assert.ok(claim);
	assert.equal(await stageDuringExpiry.finish(run.runKey, claim.leaseToken, snapshot()), null);
	assert.equal(await store.getResult(run.runKey), null);
	assert.equal(await store.getPublished('US', '2026-12-04'), null);

	const next = await store.claim(run.runKey);
	assert.ok(next);
	assert.equal((await store.finish(run.runKey, next.leaseToken, snapshot()))?.status, 'complete');
	const objects = await bucket.list({ prefix: `analysis/v1/staged/US/2026-12-04/${run.runKey}/` });
	assert.equal(objects.objects.length, 1);
	assert.equal((await store.getPublished('US'))?.run.runKey, run.runKey);
});

test('a corrupted R2 result is rejected before decoding', async () => {
	const run = await store.enqueue(input('2026-12-05', '4'));
	const claim = await store.claim(run.runKey);
	assert.ok(claim);
	await store.finish(run.runKey, claim.leaseToken, snapshot());
	const objects = await bucket.list({ prefix: `analysis/v1/staged/JP/2026-12-05/${run.runKey}/` });
	assert.equal(objects.objects.length, 1);
	await bucket.put(objects.objects[0].key, '{"rankings":["corrupt"]}');
	await assert.rejects(store.getPublished('JP'), /checksum/i);
	await assert.rejects(store.getResult(run.runKey), /checksum/i);
});
