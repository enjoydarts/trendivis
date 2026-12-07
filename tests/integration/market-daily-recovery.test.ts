import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketDailyRecoveryStore } from '../../apps/web/src/lib/server/market-daily-recovery.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});

const start = Date.parse('2026-12-01T22:00:00Z');
const session = { provider: 'eodhd', exchange: 'US', sessionDate: '2026-12-01' } as const;
const scope = { mode: 'fixture', provider: 'eodhd' } as const;
let now: number;
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let scans: MarketDailyScanStore;
let recovery: MarketDailyRecoveryStore;
let watchlist: MarketWatchlistStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const name of [
		'012_market_watchlist.sql',
		'014_market_daily_scans.sql',
		'059_market_jquants_backfill.sql',
		'061_market_daily_recovery.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	const options = { now: () => now, leaseMs: 100, maxPageAttempts: 2 };
	scans = new MarketDailyScanStore(db, options);
	recovery = new MarketDailyRecoveryStore(db, options);
	watchlist = new MarketWatchlistStore(db);
});

beforeEach(async () => {
	now = start;
	await db.batch([
		db.prepare('DELETE FROM market_jquants_backfill_jobs'),
		db.prepare('DELETE FROM market_jquants_backfill_dates'),
		db.prepare('DELETE FROM market_jquants_backfill_runs'),
		db.prepare('DELETE FROM market_jquants_backfill_previews'),
		db.prepare('DELETE FROM market_daily_scans'),
		db.prepare('DELETE FROM market_watchlist')
	]);
});

after(async () => runtime.dispose());

async function ensureJob(symbols = 'AAPL') {
	await watchlist.add('eodhd', symbols);
	const job = await scans.ensure({ ...session, ...scope });
	return { jobId: job.id, generation: 0 };
}

test('duplicate delivery failures preserve the first ticket and keep the job out of automatic dispatch', async () => {
	const target = await ensureJob();
	assert.deepEqual(await recovery.listReady(scope), [target]);
	await Promise.all([recovery.record(target, 'delivery'), recovery.record(target, 'delivery')]);
	now += 10;
	await recovery.record(target, 'delivery');
	assert.deepEqual(await recovery.list(), [
		{
			...target,
			sessionDate: session.sessionDate,
			...scope,
			kind: 'delivery',
			state: 'ready',
			failedAt: start
		}
	]);
	assert.deepEqual(await recovery.listReady(scope), []);
	assert.equal(await recovery.claim(target, 'fixture'), null);
});

test('failure pages keep timestamp and generation ties ordered and expose older replay targets', async () => {
	const target = await ensureJob();
	await recovery.record(target, 'delivery');

	const failedAt = now + 10;
	const firstId = '00000000-0000-4000-8000-000000000001';
	const secondId = '00000000-0000-4000-8000-000000000002';
	const completed = db.prepare(
		`INSERT INTO market_daily_scans (id, mode, provider, exchange, session_date, status, available_at)
		 VALUES (?, 'live', 'eodhd', 'US', ?, 'complete', ?)`
	);
	const failed = db.prepare(
		`INSERT INTO market_daily_scan_failures (job_id, generation, kind, failed_at)
		 VALUES (?, ?, 'delivery', ?)`
	);
	await db.batch([
		completed.bind(firstId, '2026-12-01', failedAt),
		completed.bind(secondId, '2026-12-02', failedAt),
		...Array.from({ length: 51 }, (_, generation) => failed.bind(firstId, generation, failedAt)),
		failed.bind(secondId, 0, failedAt)
	]);

	const first = await recovery.list(undefined, 50);
	assert.deepEqual(
		first.map(({ jobId, generation }) => [jobId, generation]),
		Array.from({ length: 50 }, (_, index) => [firstId, 50 - index])
	);
	const second = await recovery.list(undefined, 50, first.at(-1));
	assert.deepEqual(
		second.map(({ jobId, generation, state }) => [jobId, generation, state]),
		[
			[firstId, 0, 'complete'],
			[secondId, 0, 'complete'],
			[target.jobId, 0, 'ready']
		]
	);
	assert.deepEqual(await recovery.list(undefined, 50, first.at(-1)), second);
	assert.deepEqual(await recovery.list(undefined, 50, second.at(-1)), []);
	assert.deepEqual(await recovery.replay(target, scope), { ...target, generation: 1 });
});

test('a delivery failure does not invalidate an active lease or undo its successful checkpoint', async () => {
	const target = await ensureJob();
	const lease = await recovery.claim(target, 'fixture');
	assert.ok(lease);
	await recovery.record(target, 'delivery');
	assert.equal((await recovery.list(scope))[0]?.state, 'waiting');
	assert.equal(await recovery.replay(target, scope), null);
	const step = await scans.next(target.jobId, lease.leaseToken);
	assert.ok(step);
	assert.equal(
		(await scans.checkpoint(target.jobId, lease.leaseToken, step, null))?.status,
		'complete'
	);
	assert.equal((await recovery.list(scope))[0]?.state, 'complete');
	assert.equal(await recovery.replay(target, scope), null);
});

test('concurrent replay issues one generation and rejects stale delivery and claims', async () => {
	const target = await ensureJob();
	const lease = await recovery.claim(target, 'fixture');
	assert.ok(lease);
	await recovery.record(target, 'delivery');
	now = lease.leaseExpiresAt;
	const replays = await Promise.all([
		recovery.replay(target, scope),
		recovery.replay(target, scope)
	]);
	const next = { jobId: target.jobId, generation: 1 };
	assert.deepEqual(replays.filter(Boolean), [next]);
	await recovery.record(target, 'delivery');
	assert.deepEqual(await recovery.listReady(scope), [next]);
	assert.equal(await recovery.claim(target, 'fixture'), null);
	assert.equal(await recovery.claim(next, 'live'), null);
	assert.equal((await recovery.list(scope))[0]?.state, 'replayed');
	assert.ok(await recovery.claim(next, 'fixture'));
});

test('replay of a pre-migration partial scan reopens only the failed symbol and preserves its cursor', async () => {
	const target = await ensureJob('AAPL MSFT');
	const lease = await scans.claim(target.jobId, 'fixture');
	assert.ok(lease);
	const initialPage = await scans.next(target.jobId, lease.leaseToken);
	assert.ok(initialPage);
	await scans.checkpoint(target.jobId, lease.leaseToken, initialPage, 'next-page');
	const failedPage = await scans.next(target.jobId, lease.leaseToken);
	assert.ok(failedPage);
	await scans.fail(target.jobId, lease.leaseToken, failedPage, 'http_error', { retryable: false });
	const remaining = await scans.next(target.jobId, lease.leaseToken);
	assert.ok(remaining);
	assert.equal(
		(await scans.checkpoint(target.jobId, lease.leaseToken, remaining, null))?.status,
		'partial'
	);
	assert.equal((await recovery.list(scope))[0]?.kind, 'processing');
	assert.equal(await recovery.replay(target, { mode: 'live' }), null);
	assert.equal(await recovery.replay(target, { mode: 'fixture', provider: 'jquants' }), null);
	assert.deepEqual(await recovery.replay(target, scope), { ...target, generation: 1 });
	assert.deepEqual(await scans.listSymbols(target.jobId), [
		{
			symbol: 'AAPL',
			cursor: 'next-page',
			pages: 1,
			attempts: 0,
			status: 'pending',
			errorCode: null
		},
		{ symbol: 'MSFT', cursor: null, pages: 1, attempts: 0, status: 'complete', errorCode: null }
	]);
});

test('each generation records its own terminal processing failure', async () => {
	const target = await ensureJob();
	let current = target;
	for (const generation of [0, 1]) {
		const lease = await recovery.claim(current, 'fixture');
		assert.ok(lease);
		const step = await scans.next(current.jobId, lease.leaseToken);
		assert.ok(step);
		assert.equal(
			(await scans.fail(current.jobId, lease.leaseToken, step, 'http_error', { retryable: false }))
				?.status,
			'failed'
		);
		await recovery.record(current, 'processing');
		const history = await recovery.list(scope, 1);
		assert.deepEqual(
			history.map(({ kind, state, generation: recorded }) => [kind, state, recorded]),
			[['processing', 'ready', generation]]
		);
		const replay = await recovery.replay(current, scope);
		assert.ok(replay);
		current = replay;
		now += 1;
	}
	assert.deepEqual(await recovery.listReady(scope), [{ ...target, generation: 2 }]);
});

test('replaying a quarantined provider wait preserves its persisted availability', async () => {
	const target = await ensureJob();
	const lease = await recovery.claim(target, 'fixture');
	assert.ok(lease);
	const step = await scans.next(target.jobId, lease.leaseToken);
	assert.ok(step);
	const availableAt = start + 5_000;
	await scans.waitForBudget(target.jobId, lease.leaseToken, step, availableAt);
	await recovery.record(target, 'delivery');
	const next = await recovery.replay(target, scope);
	assert.ok(next);
	assert.equal(await recovery.claim(next, 'fixture'), null);
	assert.deepEqual(await recovery.listReady(scope), []);
	await recovery.record(next, 'delivery');
	const secondReplay = await recovery.replay(next, scope);
	assert.ok(secondReplay);
	assert.equal(await recovery.claim(secondReplay, 'fixture'), null);
	assert.deepEqual(await recovery.listReady(scope), []);
	now = availableAt;
	assert.deepEqual(await recovery.listReady(scope), [secondReplay]);
});

test('backfill ownership excludes even a failed daily job from the recovery workflow', async () => {
	const jp = { mode: 'fixture', provider: 'jquants' } as const;
	await watchlist.add('jquants', '7203');
	const job = await scans.ensure({ ...jp, exchange: 'JP', sessionDate: session.sessionDate });
	const target = { jobId: job.id, generation: 0 };
	await db.batch([
		db
			.prepare(
				`INSERT INTO market_jquants_backfill_previews VALUES (
			'preview', 'fixture', '2026-12-01', '2026-12-01', '2026-12-02', '["2026-12-01"]',
			1, 'fixture', ?, '2026-12-01', '2026-12-02', 0, 0, ?, ?
		)`
			)
			.bind('a'.repeat(64), now, now + 100),
		db
			.prepare(
				`INSERT INTO market_jquants_backfill_runs (
			run_id, preview_id, mode, status, session_count, available_at, created_at, updated_at
		) VALUES ('run', 'preview', 'fixture', 'running', 1, ?1, ?1, ?1)`
			)
			.bind(now),
		db
			.prepare("INSERT INTO market_jquants_backfill_dates VALUES ('run', 0, '2026-12-01', ?)")
			.bind(job.id),
		db
			.prepare("INSERT INTO market_jquants_backfill_jobs VALUES (?, 'run', '2026-12-01')")
			.bind(job.id)
	]);
	assert.deepEqual(await recovery.listReady(jp), []);
	assert.equal(await recovery.claim(target, 'fixture'), null);
	const lease = await scans.claim(job.id, 'fixture');
	assert.ok(lease);
	const step = await scans.next(job.id, lease.leaseToken);
	assert.ok(step);
	await scans.fail(job.id, lease.leaseToken, step, 'http_error', { retryable: false });
	await recovery.record(target, 'delivery');
	assert.deepEqual(await recovery.list(jp), []);
	assert.equal(await recovery.replay(target, jp), null);
});
