import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { SignalEvent } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import {
	AnalysisBatchStore,
	type AnalysisBatchInput,
	type AnalysisCompactBatchResult,
	type AnalysisRun,
	type WatchlistCompactPartialDescriptor,
	type WatchlistCompactPublicationDescriptor
} from '../../apps/web/src/lib/server/v03/batch.ts';
import { WatchlistChunkResultStore } from '../../apps/web/src/lib/server/v03/watchlist-chunk-results.ts';
import { WatchlistPublicationEventStore } from '../../apps/web/src/lib/server/v03/watchlist-publication-events.ts';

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
	const statements =
		filename === '056_private_analysis_artifact_intents.sql'
			? migration.trim().split(/\n\s*\n/)
			: migration.split(';');
	await database.batch(statements.filter((sql) => sql.trim()).map((sql) => database.prepare(sql)));
}

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	await applyMigration(db, '002_analysis_batch.sql');
	await applyMigration(db, '020_analysis_source.sql');
	await applyMigration(db, '021_analysis_scope.sql');
	await applyMigration(db, '027_private_watchlist_outcomes.sql');
	for (const migration of [
		'025_watchlist_chunk_results',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		'038_watchlist_receipt_outcomes',
		'028_private_watchlist_evaluations',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts',
		'056_private_analysis_artifact_intents'
	])
		await applyMigration(db, `${migration}.sql`);
	discoveryDb = await runtime.getD1Database('DISCOVERY_DB');
	await applyMigration(discoveryDb, '002_analysis_batch.sql');
	await applyMigration(discoveryDb, '020_analysis_source.sql');
	await applyMigration(discoveryDb, '021_analysis_scope.sql');
	await applyMigration(discoveryDb, '056_private_analysis_artifact_intents.sql');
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

test('captures all Unicode watchlist events in byte-bounded batches and rolls back together', async () => {
	const captureValueLimit = 512 * 1024;
	const sessionDate = '2026-12-31';
	const capturedBinds: { statement: 'signals' | 'links'; eventIds: string[] }[] = [];
	const boundedDatabase = new Proxy(db, {
		get(target, property, receiver) {
			if (property === 'prepare') {
				return (sql: string) => {
					const statement = target.prepare(sql);
					const capture = /INSERT INTO private_watchlist_(signals|run_signals)/.exec(sql);
					if (!capture) return statement;
					return {
						bind(...values: unknown[]) {
							const [body] = values;
							assert.ok(typeof body === 'string');
							assert.ok(
								Buffer.byteLength(body, 'utf8') <= captureValueLimit,
								'one capture statement exceeds its UTF-8 binding limit'
							);
							capturedBinds.push({
								statement: capture[1] === 'signals' ? 'signals' : 'links',
								eventIds: (JSON.parse(body) as SignalEvent[]).map(({ event_id }) => event_id)
							});
							return statement.bind(...values);
						}
					};
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const watchlist = new AnalysisBatchStore<SignalEvent[]>(boundedDatabase, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => Date.parse(`${sessionDate}T08:05:00.000Z`),
		publicationEvents: (events) => events
	});
	const run = await watchlist.enqueue(input(sessionDate, 'e'));
	const lease = await watchlist.claim(run.runKey);
	assert.ok(lease);
	const events: SignalEvent[] = Array.from({ length: 100 }, (_, index) => ({
		event_id: `utf8-${String(index).padStart(2, '0')}`,
		instrument_id: '0101',
		strategy_id: 'breakout_20',
		strategy_version: run.strategyVersion,
		engine_version: run.featureVersion,
		data_revision: 'test',
		event_date: sessionDate,
		observed_date: sessionDate,
		observed_at: run.inputCutoffAt,
		direction: 'bull',
		score: 90,
		quality_flags: Array.from({ length: 25 }, (_, flag) => `${flag}:${'漢'.repeat(76)}`),
		evidence_ids: []
	}));
	const serialized = JSON.stringify(events);
	assert.ok(serialized.length < captureValueLimit, 'fixture fits a character-based limit');
	assert.ok(
		Buffer.byteLength(serialized, 'utf8') > captureValueLimit,
		'fixture must split by bytes'
	);

	const output = { ...snapshot(undefined, ['0101']), result: events };
	await db
		.prepare(
			`CREATE TRIGGER reject_last_capture BEFORE INSERT ON private_watchlist_run_signals
			WHEN NEW.event_id = 'utf8-99' BEGIN SELECT RAISE(ABORT, 'synthetic capture failure'); END`
		)
		.run();
	try {
		await assert.rejects(
			watchlist.finish(run.runKey, lease.leaseToken, output),
			/synthetic capture failure/
		);
		assert.equal((await watchlist.getRun(run.runKey))?.status, 'active');
		assert.equal(await watchlist.getPublished('JP', sessionDate), null);
		assert.equal(
			await db.prepare('SELECT count(*) AS n FROM private_watchlist_signals').first<number>('n'),
			0
		);
	} finally {
		await db.prepare('DROP TRIGGER reject_last_capture').run();
	}

	capturedBinds.length = 0;
	assert.equal((await watchlist.finish(run.runKey, lease.leaseToken, output))?.status, 'complete');
	const signals = capturedBinds.filter(({ statement }) => statement === 'signals');
	const links = capturedBinds.filter(({ statement }) => statement === 'links');
	assert.ok(signals.length > 1);
	assert.deepEqual(
		links.map(({ eventIds }) => eventIds),
		signals.map(({ eventIds }) => eventIds)
	);
	assert.deepEqual(
		signals.flatMap(({ eventIds }) => eventIds),
		events.map(({ event_id }) => event_id)
	);
	const { results } = await db
		.prepare(
			`SELECT signal.event_json FROM private_watchlist_run_signals AS link
			JOIN private_watchlist_signals AS signal ON signal.event_id = link.event_id
			WHERE link.run_key = ? ORDER BY signal.event_id`
		)
		.bind(run.runKey)
		.all<{ event_json: string }>();
	assert.deepEqual(
		results.map(({ event_json }) => JSON.parse(event_json)),
		events
	);
});

function compactEvent(run: AnalysisRun, eventId: string, instrumentId: string): SignalEvent {
	return {
		event_id: eventId,
		instrument_id: instrumentId,
		strategy_id: 'breakout_20',
		strategy_version: run.strategyVersion,
		engine_version: run.featureVersion,
		data_revision: 'fixture-revision',
		event_date: run.sessionDate,
		observed_date: run.sessionDate,
		observed_at: run.inputCutoffAt,
		direction: 'bull',
		score: 90,
		quality_flags: [],
		evidence_ids: []
	};
}

async function seedCompactParts(run: AnalysisRun, artifacts: readonly string[]) {
	const { runKey, inputManifestHash } = run;
	await db.batch([
		db.prepare('INSERT INTO watchlist_rank_materializations VALUES (?, 2)').bind(runKey),
		db.prepare('INSERT INTO watchlist_ranking_indexes VALUES (?, 2, 1)').bind(runKey),
		db
			.prepare("INSERT INTO watchlist_publication_headers VALUES (?, ?, '{}', 2, 2, 0, '[]')")
			.bind(runKey, inputManifestHash)
	]);
	for (const [partIndex, artifact] of artifacts.entries()) {
		const id = run.eligibleInstrumentIds[partIndex];
		await db.batch([
			db
				.prepare('INSERT INTO watchlist_chunk_results VALUES (?, ?, 1, ?, 0)')
				.bind(runKey, partIndex, artifact),
			db
				.prepare('INSERT INTO watchlist_rank_parts VALUES (?, ?, ?, ?, 1)')
				.bind(runKey, partIndex, artifact, artifact),
			db
				.prepare(
					'INSERT INTO watchlist_rank_inputs (run_key,instrument_id,part_index) VALUES (?, ?, ?)'
				)
				.bind(runKey, id, partIndex),
			db
				.prepare('INSERT INTO watchlist_ranked_parts VALUES (?, ?, ?, ?)')
				.bind(runKey, partIndex, artifact, artifact),
			db
				.prepare('INSERT INTO watchlist_ranking_parts VALUES (?, ?, ?, ?)')
				.bind(runKey, partIndex, artifact, Number(partIndex === 1)),
			db
				.prepare("INSERT INTO watchlist_publication_parts VALUES (?, ?, ?, '[]')")
				.bind(runKey, partIndex, artifact)
		]);
	}
}

test('stages canonical event parts and commits compact publication, signal ledger and outcome entries together', async () => {
	const date = '2027-01-04';
	const cutoff = `${date}T08:00:00.000Z`;
	let tick = Date.parse(`${date}T09:05:00.000Z`);
	type Result = SignalEvent[] | WatchlistCompactPublicationDescriptor;
	const watchlist = new AnalysisBatchStore<Result>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => tick,
		publicationEvents: (result) => {
			assert.ok(Array.isArray(result), 'compact finish must not call the legacy event binder');
			return result;
		}
	});
	const original = await watchlist.enqueue({ ...input(date, '4'), inputCutoffAt: cutoff });
	const originalLease = await watchlist.claim(original.runKey);
	assert.ok(originalLease);
	const reused = compactEvent(original, 'compact-reused', '0101');
	assert.equal(
		(
			await watchlist.finish(original.runKey, originalLease.leaseToken, {
				...snapshot(),
				result: [reused]
			})
		)?.status,
		'complete'
	);

	const run = await watchlist.enqueue({ ...input(date, '5'), inputCutoffAt: cutoff });
	const lease = await watchlist.claim(run.runKey);
	assert.ok(lease);
	const compact: AnalysisCompactBatchResult = {
		manifestHash: run.inputManifestHash,
		partCount: 2,
		candidateCount: 1,
		result: { format: 'watchlist-indexed-v1', manifestHash: run.inputManifestHash, partCount: 2 }
	};
	const events = new WatchlistPublicationEventStore(db);
	const artifacts = ['a'.repeat(64), 'b'.repeat(64)];
	await seedCompactParts(run, artifacts);
	await assert.rejects(
		events.stage(run.runKey, [{ partIndex: 0, artifactHash: artifacts[1], events: [] }]),
		/canonical/
	);
	await assert.rejects(
		events.stage(run.runKey, [
			{
				partIndex: 1,
				artifactHash: artifacts[1],
				events: [compactEvent(run, 'wrong-instrument', '0101')]
			}
		]),
		/not null|constraint/i
	);
	await assert.rejects(
		events.stage(run.runKey, [
			{
				partIndex: 1,
				artifactHash: artifacts[1],
				events: [
					{
						...compactEvent(run, 'too-late', '100A'),
						observed_at: `${date}T08:00:00.000001Z`
					}
				]
			}
		]),
		/not null|constraint/i
	);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS n FROM watchlist_staged_event_parts WHERE run_key = ?')
			.bind(run.runKey)
			.first<number>('n'),
		0
	);

	const emptyPart = { partIndex: 0, artifactHash: artifacts[0], events: [] };
	await events.stage(run.runKey, [emptyPart]);
	assert.equal(await watchlist.finishCompact(run.runKey, lease.leaseToken, compact), null);
	const fresh = compactEvent(run, 'compact-fresh', '100A');
	const completedPart = {
		partIndex: 1,
		artifactHash: artifacts[1],
		events: [compactEvent(run, reused.event_id, '100A'), fresh]
	};
	await events.stage(run.runKey, [completedPart]);
	await events.stage(run.runKey, [
		{ ...completedPart, events: [...completedPart.events].reverse() }
	]);
	await assert.rejects(
		events.stage(run.runKey, [{ ...completedPart, events: [fresh] }]),
		/canonical/
	);
	assert.equal(await watchlist.finishCompact(run.runKey, 'wrong-token', compact), null);
	assert.equal(
		await watchlist.finishCompact(run.runKey, lease.leaseToken, { ...compact, candidateCount: 0 }),
		null
	);
	assert.equal((await watchlist.getPublished('JP', date))?.run.runKey, original.runKey);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS n FROM private_watchlist_outcome_entries WHERE run_key = ?')
			.bind(run.runKey)
			.first<number>('n'),
		0
	);

	await db
		.prepare(
			`CREATE TRIGGER reject_compact_projection BEFORE INSERT ON private_watchlist_outcome_entries
		WHEN NEW.event_id = 'compact-fresh' BEGIN SELECT RAISE(ABORT, 'compact projection failure'); END`
		)
		.run();
	try {
		await assert.rejects(
			watchlist.finishCompact(run.runKey, lease.leaseToken, compact),
			/compact projection failure/
		);
		assert.equal((await watchlist.getRun(run.runKey))?.status, 'active');
		assert.equal((await watchlist.getPublished('JP', date))?.run.runKey, original.runKey);
		assert.equal(
			await db
				.prepare(
					"SELECT count(*) AS n FROM private_watchlist_signals WHERE event_id = 'compact-fresh'"
				)
				.first<number>('n'),
			0
		);
	} finally {
		await db.prepare('DROP TRIGGER reject_compact_projection').run();
	}

	tick += 100;
	const done = await watchlist.finishCompact(run.runKey, lease.leaseToken, compact);
	assert.equal(done?.status, 'complete');
	assert.equal(done.completedCount, 2);
	assert.equal(done.candidateCount, 1);
	assert.equal(done.publishedAt, new Date(tick).toISOString());
	assert.deepEqual(await watchlist.finishCompact(run.runKey, lease.leaseToken, compact), done);
	assert.equal(
		await watchlist.finishCompact(run.runKey, lease.leaseToken, { ...compact, candidateCount: 0 }),
		null
	);
	assert.deepEqual((await watchlist.getPublished('JP', date))?.result, compact.result);
	const { results } = await db
		.prepare(
			`SELECT entry.instrument_id, entry.event_id, signal.first_run_key, signal.first_published_at
		 FROM private_watchlist_outcome_entries AS entry JOIN private_watchlist_signals AS signal USING (event_id)
		 WHERE entry.run_key = ? ORDER BY entry.instrument_id, entry.event_id`
		)
		.bind(run.runKey)
		.all();
	assert.deepEqual(results, [
		{
			instrument_id: '0101',
			event_id: reused.event_id,
			first_run_key: original.runKey,
			first_published_at: new Date(tick - 100).toISOString()
		},
		{
			instrument_id: '100A',
			event_id: fresh.event_id,
			first_run_key: run.runKey,
			first_published_at: done.publishedAt
		}
	]);
});

test('backfills outcome entries for an already recorded watchlist signal linkage', async () => {
	const historical = new AnalysisBatchStore<Snapshot>(discoveryDb, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => Date.parse('2026-09-30T09:00:00Z')
	});
	const run = await historical.enqueue(input('2026-09-30', 'a'));
	const lease = await historical.claim(run.runKey);
	assert.ok(lease);
	const finished = await historical.finish(run.runKey, lease.leaseToken, snapshot());
	assert.ok(finished?.publishedAt);
	await applyMigration(discoveryDb, '027_private_watchlist_outcomes.sql');
	const event = compactEvent(run, 'old-watchlist-link', '100A');
	await discoveryDb.batch([
		discoveryDb
			.prepare('INSERT INTO private_watchlist_signals VALUES (?, ?, ?, ?, ?, ?, ?)')
			.bind(
				event.event_id,
				event.instrument_id,
				run.runKey,
				finished.publishedAt,
				JSON.stringify(event),
				run.inputManifestHash,
				run.sessionDate
			),
		discoveryDb
			.prepare('INSERT INTO private_watchlist_run_signals VALUES (?, ?)')
			.bind(run.runKey, event.event_id)
	]);
	for (const migration of [
		'025_watchlist_chunk_results',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events'
	])
		await applyMigration(discoveryDb, `${migration}.sql`);
	const projected = await discoveryDb
		.prepare('SELECT run_key, instrument_id, event_id FROM private_watchlist_outcome_entries')
		.all();
	assert.deepEqual(projected.results, [
		{ run_key: run.runKey, instrument_id: event.instrument_id, event_id: event.event_id }
	]);
});

test('compact partial finish requires a private JP watchlist lease for the frozen manifest', async () => {
	const watchlist = new AnalysisBatchStore<Snapshot>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => now
	});
	const run = await watchlist.enqueue(input('2026-12-25', 'f'));
	const lease = await watchlist.claim(run.runKey);
	assert.ok(lease);
	const output = {
		manifestHash: run.inputManifestHash,
		partCount: 1,
		result: {
			format: 'watchlist-partial-v1',
			manifestHash: run.inputManifestHash,
			partCount: 1,
			attempt: lease.run.attempts
		}
	} as const;
	assert.equal(await store.finishCompactPartial(run.runKey, lease.leaseToken, output), null);
	await assert.rejects(
		watchlist.finishCompactPartial(run.runKey, lease.leaseToken, {
			...output,
			manifestHash: 'a'.repeat(64)
		}),
		/invalid compact watchlist partial/i
	);
	assert.equal(await watchlist.finishCompactPartial(run.runKey, 'other-lease', output), null);
	assert.equal((await watchlist.getRun(run.runKey))?.status, 'active');
});

test('compact partial finish records exact mixed outcomes across attempts and keeps the prior JP publication', async () => {
	let clock = now;
	const options = {
		source: 'private',
		scope: 'watchlist',
		now: () => clock,
		leaseMs: 100,
		retryBaseMs: 20,
		random: () => 0,
		publicationEvents: () => {
			throw new Error('A compact partial run must never capture signals');
		}
	} as const;
	const watchlist = new AnalysisBatchStore<Snapshot | WatchlistCompactPartialDescriptor>(
		db,
		bucket,
		options
	);
	const originalStore = new AnalysisBatchStore<Snapshot>(db, bucket, {
		...options,
		publicationEvents: undefined
	});
	const date = '2026-12-26';
	const original = await originalStore.enqueue(input(date, 'a'));
	const originalLease = await originalStore.claim(original.runKey);
	assert.ok(originalLease);
	await originalStore.finish(original.runKey, originalLease.leaseToken, snapshot());
	const run = await watchlist.enqueue({
		...input(date, 'b'),
		eligibleInstrumentIds: [
			'jquants:01010',
			'jquants:01020',
			'jquants:01030',
			'jquants:01040',
			'jquants:01050',
			'jquants:01060',
			'jquants:01070'
		]
	});
	const saved = new WatchlistChunkResultStore(db, options);
	const first = await watchlist.claim(run.runKey);
	assert.ok(first);
	const successfulPartHash = 'c'.repeat(64);
	const oldFailureHash = 'd'.repeat(64);
	const newFailureHash = 'e'.repeat(64);
	assert.equal(
		(await saved.save(run.runKey, first.leaseToken, 0, successfulPartHash, false)).status,
		'saved'
	);
	assert.equal(
		(await saved.save(run.runKey, first.leaseToken, 1, oldFailureHash, true)).status,
		'saved'
	);
	async function summarize(
		part: number,
		attempt: number,
		hash: string,
		outcomes: ReadonlyArray<readonly [instrumentId: string, reason: string | null]>
	) {
		await db.batch([
			db
				.prepare(
					`INSERT INTO watchlist_receipt_outcome_summaries
					(run_key, part_index, attempt, artifact_sha256, member_count, failed_count, outcomes_sha256)
					VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					run.runKey,
					part,
					attempt,
					hash,
					outcomes.length,
					outcomes.filter(([, reason]) => reason !== null).length,
					'f'.repeat(64)
				),
			...outcomes.map(([id, reason]) =>
				db
					.prepare(
						`INSERT INTO watchlist_receipt_instrument_outcomes
						(run_key, part_index, attempt, instrument_id, failure_reason)
						VALUES (?, ?, ?, ?, ?)`
					)
					.bind(run.runKey, part, attempt, id, reason)
			)
		]);
	}
	await summarize(0, 1, successfulPartHash, [
		['jquants:01010', null],
		['jquants:01020', null],
		['jquants:01030', null],
		['jquants:01040', null],
		['jquants:01050', null]
	]);
	await summarize(1, 1, oldFailureHash, [
		['jquants:01060', 'feature_input_invalid'],
		['jquants:01070', null]
	]);
	await watchlist.fail(run.runKey, first.leaseToken, 'worker interrupted');
	assert.equal((await watchlist.retry(run.runKey))?.status, 'queued');
	clock += 10;
	const second = await watchlist.claim(run.runKey);
	assert.ok(second);
	assert.equal(second.run.attempts, 2);
	const output = {
		manifestHash: run.inputManifestHash,
		partCount: 2,
		result: {
			format: 'watchlist-partial-v1',
			manifestHash: run.inputManifestHash,
			partCount: 2,
			attempt: second.run.attempts
		}
	} as const;
	assert.equal(await watchlist.finishCompactPartial(run.runKey, first.leaseToken, output), null);
	assert.equal(await watchlist.finishCompactPartial(run.runKey, second.leaseToken, output), null);
	assert.equal(
		(await saved.save(run.runKey, second.leaseToken, 1, newFailureHash, true)).status,
		'saved'
	);
	assert.equal(await watchlist.finishCompactPartial(run.runKey, second.leaseToken, output), null);
	await summarize(1, 2, newFailureHash, [
		['jquants:01060', null],
		['jquants:99990', 'feature_input_invalid']
	]);
	assert.equal(await watchlist.finishCompactPartial(run.runKey, second.leaseToken, output), null);
	await db
		.prepare(
			`UPDATE watchlist_receipt_instrument_outcomes SET instrument_id = 'jquants:01070'
			WHERE run_key = ? AND part_index = 1 AND attempt = 2 AND instrument_id = 'jquants:99990'`
		)
		.bind(run.runKey)
		.run();

	const [partial, replay] = await Promise.all([
		watchlist.finishCompactPartial(run.runKey, second.leaseToken, output),
		watchlist.finishCompactPartial(run.runKey, second.leaseToken, output)
	]);
	assert.ok(partial);
	assert.deepEqual(replay, partial);
	assert.equal(partial.status, 'partial');
	assert.equal(partial.completedCount, 6);
	assert.equal(partial.failedCount, 1);
	assert.equal(partial.candidateCount, 0);
	assert.deepEqual(partial.failures, { 'jquants:01070': 'feature_input_invalid' });
	assert.equal(partial.publishedAt, null);
	assert.equal(partial.retryAfterAt, new Date(clock + 20).toISOString());
	assert.deepEqual((await watchlist.getResult(run.runKey))?.result, output.result);
	assert.equal(
		await watchlist.finishCompactPartial(run.runKey, second.leaseToken, {
			...output,
			partCount: 3,
			result: { ...output.result, partCount: 3 }
		}),
		null
	);
	assert.equal((await watchlist.getPublished('JP', date))?.run.runKey, original.runKey);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS n FROM private_watchlist_run_signals WHERE run_key = ?')
			.bind(run.runKey)
			.first('n'),
		0
	);
	assert.equal(await watchlist.retry(run.runKey, { expectedAttempt: first.run.attempts }), null);
	assert.equal((await watchlist.getRun(run.runKey))?.status, 'partial');
	await assert.rejects(watchlist.retry(run.runKey, { expectedAttempt: 0 }), /invalid.*attempt/i);
	assert.equal(
		(await watchlist.retry(run.runKey, { expectedAttempt: second.run.attempts }))?.status,
		'queued'
	);
	assert.equal(await watchlist.claim(run.runKey), null);
	clock += 20;
	const third = await watchlist.claim(run.runKey);
	assert.ok(third);
	assert.equal(third.run.attempts, 3);
	assert.equal(
		(await saved.save(run.runKey, third.leaseToken, 1, newFailureHash, true)).status,
		'saved'
	);
	await summarize(1, 3, newFailureHash, [
		['jquants:01060', null],
		['jquants:01070', 'feature_input_invalid']
	]);
	const expiresWhileStaging = new AnalysisBatchStore(
		db,
		{
			get: (key) => bucket.get(key),
			put: async (key, bytes, putOptions) => {
				const saved = await bucket.put(key, bytes, putOptions);
				clock += 100;
				return saved;
			}
		},
		options
	);
	assert.equal(
		await expiresWhileStaging.finishCompactPartial(run.runKey, third.leaseToken, {
			...output,
			result: { ...output.result, attempt: third.run.attempts }
		}),
		null
	);
	assert.equal(await watchlist.getResult(run.runKey), null);
	assert.equal((await watchlist.getPublished('JP', date))?.run.runKey, original.runKey);
});

test('a private snapshot losing its same-token race before intent registration returns the winner', async () => {
	const live = new AnalysisBatchStore<Snapshot>(db, bucket, { source: 'private', now: () => now });
	const queued = await live.enqueue(input('2026-01-13', 'a'));
	const lease = await live.claim(queued.runKey);
	assert.ok(lease);
	let markEntered: () => void = () => undefined;
	let resumeWrite: () => void = () => undefined;
	const entered = new Promise<void>((resolve) => {
		markEntered = resolve;
	});
	const resume = new Promise<void>((resolve) => {
		resumeWrite = resolve;
	});
	const guarded = new Proxy(db, {
		get(target, property, receiver) {
			if (property === 'prepare') {
				return (sql: string) => {
					const statement = target.prepare(sql);
					if (!sql.includes('INSERT INTO private_analysis_artifact_intents')) return statement;
					return {
						bind(...args: unknown[]) {
							const bound = statement.bind(...args);
							return {
								async run() {
									markEntered();
									await resume;
									return bound.run();
								}
							};
						}
					};
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const delayed = new AnalysisBatchStore<Snapshot>(guarded, bucket, {
		source: 'private',
		now: () => now
	});
	const slower = delayed.finish(lease.run.runKey, lease.leaseToken, snapshot());
	await entered;
	try {
		const winner = await live.finish(lease.run.runKey, lease.leaseToken, snapshot());
		assert.equal(winner?.status, 'complete');
		resumeWrite();
		assert.deepEqual(await slower, winner);
	} finally {
		resumeWrite();
	}
	const { results } = await db
		.prepare('SELECT settled_at FROM private_analysis_artifact_intents WHERE run_key = ?')
		.bind(queued.runKey)
		.all<{ settled_at: string | null }>();
	assert.equal(results.length, 1);
	assert.ok(results[0].settled_at);
});
