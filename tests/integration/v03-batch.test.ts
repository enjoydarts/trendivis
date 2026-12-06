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
	d1Databases: ['DB', 'LEGACY_DB', 'DISCOVERY_DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let discoveryDb: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let store: AnalysisBatchStore<Snapshot>;
let now = Date.parse('2026-12-01T00:00:00Z');

async function applyMigration(database: typeof db, filename: string) {
	const migration = await readFile(
		new URL(`../../migrations/${filename}`, import.meta.url),
		'utf8'
	);
	await database.batch(
		migration
			.split(';')
			.filter((sql) => sql.trim())
			.map((sql) => database.prepare(sql))
	);
}

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	await applyMigration(db, '002_analysis_batch.sql');
	await applyMigration(db, '020_analysis_source.sql');
	await applyMigration(db, '021_analysis_scope.sql');
	discoveryDb = await runtime.getD1Database('DISCOVERY_DB');
	await applyMigration(discoveryDb, '002_analysis_batch.sql');
	await applyMigration(discoveryDb, '020_analysis_source.sql');
	await applyMigration(discoveryDb, '021_analysis_scope.sql');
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

test('claimNext atomically takes different queued runs in order and cannot reach another scope', async () => {
	let clock = now;
	const discovery = new AnalysisBatchStore<Snapshot>(discoveryDb, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => clock,
		leaseMs: 100
	});
	const single = new AnalysisBatchStore<Snapshot>(discoveryDb, bucket, {
		source: 'private',
		now: () => clock,
		leaseMs: 100,
		maxAttempts: 1
	});
	const fixture = new AnalysisBatchStore<Snapshot>(discoveryDb, bucket, { now: () => now });
	const singleRun = await single.enqueue(input('2026-12-10', 'a'));
	assert.ok(await single.claim(singleRun.runKey));
	const fixtureRun = await fixture.enqueue(input('2026-12-10', 'a'));
	clock += 100;
	const first = await discovery.enqueue(input('2026-12-11', 'a'));
	const second = await discovery.enqueue(input('2026-12-10', 'a'));
	const third = await discovery.enqueue(input('2026-12-09', 'a'));
	const firstLease = await discovery.claimNext();
	assert.equal(firstLease?.run.runKey, first.runKey);
	const remaining = (
		await Promise.all([discovery.claimNext(), discovery.claimNext(), discovery.claimNext()])
	).filter((lease) => lease !== null);
	assert.deepEqual(
		remaining.map(({ run }) => run.runKey).sort(),
		[second.runKey, third.runKey].sort()
	);
	assert.notEqual(remaining[0].leaseToken, remaining[1].leaseToken);
	assert.equal(await discovery.claimNext(), null);
	assert.equal((await single.getRun(singleRun.runKey))?.status, 'active');
	assert.equal((await fixture.getRun(fixtureRun.runKey))?.status, 'queued');
	assert.ok(firstLease);
	for (const lease of [firstLease, ...remaining]) {
		assert.equal(lease.run.attempts, 1);
		assert.equal(
			(await discovery.finish(lease.run.runKey, lease.leaseToken, snapshot()))?.status,
			'complete'
		);
	}
});

test('claimNext respects retry backoff and reclaims expired leases without letting exhausted runs block work', async () => {
	const discovery = new AnalysisBatchStore<Snapshot>(discoveryDb, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => now,
		leaseMs: 100,
		maxAttempts: 2,
		retryBaseMs: 20,
		random: () => 0
	});
	const exhausted = await discovery.enqueue(input('2026-12-12', 'a'));
	assert.ok(await discovery.claim(exhausted.runKey));
	now += 100;
	const finalLease = await discovery.claim(exhausted.runKey);
	assert.equal(finalLease?.run.attempts, 2);
	const reclaim = await discovery.enqueue(input('2026-12-13', 'a'));
	const originalLease = await discovery.claim(reclaim.runKey);
	assert.ok(originalLease);
	const retry = await discovery.enqueue(input('2026-12-14', 'a'));
	const failedLease = await discovery.claim(retry.runKey);
	assert.ok(failedLease);
	await discovery.fail(retry.runKey, failedLease.leaseToken, 'retry later');
	assert.equal(await discovery.claimNext(), null);
	assert.equal((await discovery.retry(retry.runKey))?.status, 'queued');
	assert.equal(await discovery.claimNext(), null);
	now += 10;
	const due = await discovery.claimNext();
	assert.equal(due?.run.runKey, retry.runKey);
	assert.ok(due);
	assert.equal(
		(await discovery.finish(retry.runKey, due.leaseToken, snapshot()))?.status,
		'complete'
	);

	const waiting = await discovery.enqueue(input('2026-12-16', 'a'));
	now += 90;
	const fresh = await discovery.enqueue(input('2026-12-15', 'a'));
	assert.equal((await discovery.claimNext())?.run.runKey, waiting.runKey);
	const reclaimed = await discovery.claimNext();
	assert.equal(reclaimed?.run.runKey, reclaim.runKey);
	assert.equal(reclaimed?.run.attempts, 2);
	assert.notEqual(reclaimed?.leaseToken, originalLease.leaseToken);
	assert.equal(await discovery.finish(reclaim.runKey, originalLease.leaseToken, snapshot()), null);
	assert.partialDeepStrictEqual(await discovery.getRun(exhausted.runKey), {
		status: 'failed',
		error: 'Analysis lease expired on the final attempt',
		leaseExpiresAt: null
	});
	assert.equal(await discovery.retry(exhausted.runKey), null);
	assert.equal((await discovery.claimNext())?.run.runKey, fresh.runKey);
	assert.equal(await discovery.claimNext(), null);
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

test('fixture and private runs isolate identities, leases, staged snapshots, publications and staleness', async () => {
	const scoped = new AnalysisBatchStore<Snapshot>(db, bucket, {
		source: 'private',
		now: () => now,
		leaseMs: 100
	});
	const manifest = input('2026-12-10', 'a');
	const [fixture, live] = await Promise.all([store.enqueue(manifest), scoped.enqueue(manifest)]);
	assert.equal(fixture.runKey, '53e2c930fa964ebda8b69d741e8c012e879ef90fc79e1057d96e6d492f55231a');
	assert.notEqual(fixture.runKey, live.runKey);
	assert.equal(await store.getRun(live.runKey), null);
	assert.equal(await scoped.getRun(fixture.runKey), null);
	assert.deepEqual(
		(await scoped.listRuns()).map((run) => run.runKey),
		[live.runKey]
	);
	assert.equal(await store.claim(live.runKey), null);
	const lease = await scoped.claim(live.runKey);
	assert.ok(lease);
	assert.equal(await store.getActiveLease(live.runKey, lease.leaseToken), null);
	assert.equal(await scoped.getActiveLease(live.runKey, 'wrong-token'), null);
	now += 10;
	assert.deepEqual(await scoped.getActiveLease(live.runKey, lease.leaseToken), lease);
	assert.equal(await store.heartbeat(live.runKey, lease.leaseToken), null);
	assert.equal(await store.fail(live.runKey, lease.leaseToken, 'foreign worker'), null);
	assert.equal(await store.finish(live.runKey, lease.leaseToken, snapshot()), null);
	const completed = await scoped.finish(
		live.runKey,
		lease.leaseToken,
		snapshot(undefined, ['0101'])
	);
	assert.equal(completed?.status, 'complete');
	assert.equal(await scoped.getActiveLease(live.runKey, lease.leaseToken), null);
	assert.deepEqual(await scoped.getCompletedAttempt(live.runKey, lease.leaseToken), completed);
	assert.equal(await scoped.getCompletedAttempt(live.runKey, 'wrong-token'), null);
	assert.equal(await store.getCompletedAttempt(live.runKey, lease.leaseToken), null);
	assert.equal(await store.getResult(live.runKey), null);
	assert.equal(await store.getPublished('JP', '2026-12-10'), null);
	assert.equal((await scoped.getPublished('JP', '2026-12-10'))?.run.runKey, live.runKey);
	assert.deepEqual((await scoped.getPublished('JP'))?.result, { rankings: ['0101'] });
	assert.equal(
		(await bucket.list({ prefix: `analysis/v1/private/staged/JP/2026-12-10/${live.runKey}/` }))
			.objects.length,
		1
	);
	assert.equal(
		(await bucket.list({ prefix: `analysis/v1/staged/JP/2026-12-10/${live.runKey}/` })).objects
			.length,
		0
	);

	const fixtureLease = await store.claim(fixture.runKey);
	assert.ok(fixtureLease);
	await store.finish(fixture.runKey, fixtureLease.leaseToken, snapshot(undefined, ['100A']));
	assert.deepEqual((await store.getPublished('JP'))?.result, { rankings: ['100A'] });
	const next = await scoped.enqueue(input('2026-12-11', 'b'));
	const nextLease = await scoped.claim(next.runKey);
	assert.ok(nextLease);
	const failed = await scoped.fail(next.runKey, nextLease.leaseToken, 'fixture cannot see this');
	assert.equal(failed?.status, 'failed');
	assert.equal(await store.retry(next.runKey), null);
	assert.equal((await scoped.getPublished('JP'))?.stale, true);
	assert.equal((await store.getPublished('JP'))?.stale, false);
	assert.deepEqual(await scoped.getCompletedAttempt(next.runKey, nextLease.leaseToken), failed);
	await scoped.retry(next.runKey);
	assert.equal(await scoped.getCompletedAttempt(next.runKey, nextLease.leaseToken), null);
});

test('private watchlist runs cannot cross default run state, publications, or staleness', async () => {
	const source = { source: 'private', now: () => now, leaseMs: 100 } as const;
	const single = new AnalysisBatchStore<Snapshot>(db, bucket, source);
	const watchlist = new AnalysisBatchStore<Snapshot>(db, bucket, { ...source, scope: 'watchlist' });
	assert.throws(() => new AnalysisBatchStore(db, bucket, { scope: 'watchlist' }), /scope/i);
	const manifest = input('2026-12-12', 'a');
	const singleRun = await single.enqueue(manifest);
	const watchlistRun = await watchlist.enqueue(manifest);
	assert.notEqual(watchlistRun.runKey, singleRun.runKey);
	assert.equal((await watchlist.enqueue(manifest)).runKey, watchlistRun.runKey);
	assert.equal(await watchlist.getRun(singleRun.runKey), null);
	assert.equal(await single.getRun(watchlistRun.runKey), null);
	assert.deepEqual(
		(await watchlist.listRuns('JP')).map(({ runKey }) => runKey),
		[watchlistRun.runKey]
	);
	assert.equal(await single.claim(watchlistRun.runKey), null);
	const lease = await watchlist.claim(watchlistRun.runKey);
	assert.ok(lease);
	assert.equal(await single.getActiveLease(watchlistRun.runKey, lease.leaseToken), null);
	assert.equal(await single.heartbeat(watchlistRun.runKey, lease.leaseToken), null);
	assert.equal(await single.fail(watchlistRun.runKey, lease.leaseToken, 'out of scope'), null);
	assert.equal(await single.finish(watchlistRun.runKey, lease.leaseToken, snapshot()), null);
	const completed = await watchlist.finish(
		watchlistRun.runKey,
		lease.leaseToken,
		snapshot(undefined, ['0101'])
	);
	assert.equal(completed?.status, 'complete');
	assert.deepEqual(
		await watchlist.getCompletedAttempt(watchlistRun.runKey, lease.leaseToken),
		completed
	);
	assert.equal(await single.getCompletedAttempt(watchlistRun.runKey, lease.leaseToken), null);
	assert.equal(await single.getResult(watchlistRun.runKey), null);
	assert.equal(await single.getPublished('JP', manifest.sessionDate), null);
	assert.equal(
		(await watchlist.getPublished('JP', manifest.sessionDate))?.run.runKey,
		watchlistRun.runKey
	);
	assert.equal(
		(
			await bucket.list({
				prefix: `analysis/v1/private/watchlist/staged/JP/${manifest.sessionDate}/${watchlistRun.runKey}/`
			})
		).objects.length,
		1
	);

	const singleLease = await single.claim(singleRun.runKey);
	assert.ok(singleLease);
	await single.finish(singleRun.runKey, singleLease.leaseToken, snapshot(undefined, ['100A']));
	const next = await watchlist.enqueue(input('2026-12-13', 'b'));
	const nextLease = await watchlist.claim(next.runKey);
	assert.ok(nextLease);
	await watchlist.fail(next.runKey, nextLease.leaseToken, 'watchlist failure');
	assert.equal(await single.retry(next.runKey), null);
	assert.equal((await watchlist.getPublished('JP'))?.stale, true);
	assert.equal((await single.getPublished('JP'))?.stale, false);
	assert.equal((await single.getPublished('JP'))?.run.runKey, singleRun.runKey);
});

test('migration preserves a previous fixture pointer and enforces publication scope in D1', async () => {
	const legacy = await runtime.getD1Database('LEGACY_DB');
	await applyMigration(legacy, '002_analysis_batch.sql');
	const runKey = '1'.repeat(64);
	await legacy.batch([
		legacy
			.prepare(
				`INSERT INTO analysis_runs
			(sequence, run_key, market, session_date, input_manifest_hash, input_cutoff_at,
			 feature_version, strategy_version, eligible_ids_json, eligible_count, status, created_at)
			VALUES (1, ?, 'JP', '2026-01-06', ?, '2026-01-06T00:00:00.000000Z',
			 'features/1', 'strategies/1', '[]', 0, 'complete', '2026-01-06T00:00:00.000Z'),
			(2, ?, 'JP', '2026-01-06', ?, '2026-01-06T00:00:00.000000Z',
			 'features/1', 'strategies/1', '[]', 0, 'complete', '2026-01-06T00:00:00.000Z')`
			)
			.bind(runKey, 'a'.repeat(64), '2'.repeat(64), 'b'.repeat(64)),
		legacy.prepare("INSERT INTO analysis_publications VALUES ('JP', 1)")
	]);
	await applyMigration(legacy, '020_analysis_source.sql');
	await legacy.batch([
		legacy.prepare("UPDATE analysis_runs SET source = 'private' WHERE sequence = 2"),
		legacy.prepare("INSERT INTO analysis_publications VALUES ('private', 'JP', 2)")
	]);
	await applyMigration(legacy, '021_analysis_scope.sql');
	const scoped = new AnalysisBatchStore<Snapshot>(legacy, bucket, { source: 'private' });
	const fixture = new AnalysisBatchStore<Snapshot>(legacy, bucket);
	assert.equal((await fixture.getRun(runKey))?.status, 'complete');
	assert.equal(await scoped.getRun(runKey), null);
	assert.deepEqual(
		(
			await legacy
				.prepare(
					'SELECT source, scope, market, run_sequence FROM analysis_publications ORDER BY source'
				)
				.all()
		).results,
		[
			{ source: 'fixture', scope: 'default', market: 'JP', run_sequence: 1 },
			{ source: 'private', scope: 'default', market: 'JP', run_sequence: 2 }
		]
	);
	await assert.rejects(
		legacy
			.prepare("INSERT INTO analysis_publications VALUES ('private', 'watchlist', 'JP', 2)")
			.run(),
		/foreign key/i
	);
	await assert.rejects(
		legacy
			.prepare(
				`UPDATE analysis_publications SET run_sequence = 2
				WHERE source = 'fixture' AND scope = 'default' AND market = 'JP'`
			)
			.run(),
		/foreign key/i
	);
	await assert.rejects(
		legacy
			.prepare("INSERT INTO analysis_publications VALUES ('private', 'default', 'US', 1)")
			.run(),
		/foreign key/i
	);
	await assert.rejects(
		legacy
			.prepare("INSERT INTO analysis_publications VALUES ('fixture', 'default', 'US', 1)")
			.run(),
		/foreign key/i
	);
	await assert.rejects(
		legacy.prepare("UPDATE analysis_runs SET scope = 'watchlist' WHERE sequence = 1").run(),
		/check constraint/i
	);
});
