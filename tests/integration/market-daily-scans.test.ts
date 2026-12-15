import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketDailyScanStore;
let watchlist: MarketWatchlistStore;
let now: number;
const start = Date.parse('2026-12-01T22:00:00Z');
const session = { provider: 'eodhd', exchange: 'US', sessionDate: '2026-12-01' } as const;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const name of ['012_market_watchlist.sql', '014_market_daily_scans.sql']) {
		const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	watchlist = new MarketWatchlistStore(db);
	store = new MarketDailyScanStore(db, {
		now: () => now,
		leaseMs: 100,
		maxPageAttempts: 2,
		retryBaseMs: 20
	});
});

beforeEach(async () => {
	now = start;
	await db.batch([
		db.prepare('DELETE FROM market_daily_scans'),
		db.prepare('DELETE FROM market_watchlist')
	]);
});

after(async () => runtime.dispose());

test('concurrent scheduling freezes enabled provider symbols for that session', async () => {
	await watchlist.add('jquants', '7203');
	await watchlist.add('eodhd', 'AAPL MSFT GSPC.INDX');
	await watchlist.setEnabled('eodhd', 'MSFT', false);
	const [first, duplicate] = await Promise.all([store.ensure(session), store.ensure(session)]);
	assert.deepEqual(first, duplicate);
	assert.equal(first.status, 'queued');
	await watchlist.remove('eodhd', 'AAPL');
	await watchlist.add('eodhd', 'NVDA');
	await watchlist.setEnabled('eodhd', 'MSFT', true);
	assert.deepEqual(await store.ensure(session), first);
	assert.deepEqual(
		(await store.listSymbols(first.id)).map(({ symbol }) => symbol),
		['AAPL', 'GSPC.INDX']
	);
	const following = await store.ensure({ ...session, sessionDate: '2026-12-02' });
	assert.notEqual(following.id, first.id);
	assert.deepEqual(
		(await store.listSymbols(following.id)).map(({ symbol }) => symbol),
		['GSPC.INDX', 'MSFT', 'NVDA']
	);
	const japanese = await store.ensure({
		...session,
		provider: 'jquants',
		exchange: 'JP',
		mode: 'fixture'
	});
	assert.deepEqual(
		(await store.listSymbols(japanese.id)).map(({ symbol }) => symbol),
		['72030']
	);
});

test('live Japan stages the whole exchange and a permanent master failure stops prices', async () => {
	const job = await store.ensure({
		provider: 'jquants',
		exchange: 'JP',
		sessionDate: session.sessionDate
	});
	assert.deepEqual(
		(await store.listSymbols(job.id)).map(({ symbol }) => symbol),
		['@master', '@prices']
	);
	const lease = await store.claim(job.id);
	assert.ok(lease);
	const step = await store.next(job.id, lease.leaseToken);
	assert.equal(step?.symbol, '@master');
	assert.ok(step);
	assert.equal(
		(await store.fail(job.id, lease.leaseToken, step, 'invalid_response', { retryable: false }))
			?.status,
		'failed'
	);
	assert.deepEqual(
		(await store.listSymbols(job.id)).map(({ status }) => status),
		['failed', 'failed']
	);
});

test('an empty snapshot stays complete after symbols are added', async () => {
	const job = await store.ensure(session);
	assert.equal(job.status, 'complete');
	await watchlist.add('eodhd', 'AAPL');
	assert.deepEqual(await store.ensure(session), job);
	assert.deepEqual(await store.listReady(), []);
	assert.equal(await store.claim(job.id), null);
});

test('seeds the independent US benchmark in live mode without an enabled watchlist', async () => {
	const job = await store.ensure({ ...session, includeUsBenchmark: true });
	assert.equal(job.status, 'queued');
	assert.deepEqual(
		(await store.listSymbols(job.id)).map(({ symbol }) => symbol),
		['GSPC.INDX']
	);
	await watchlist.add('eodhd', 'GSPC.INDX');
	const next = await store.ensure({
		...session,
		sessionDate: '2026-12-02',
		includeUsBenchmark: true
	});
	assert.deepEqual(
		(await store.listSymbols(next.id)).map(({ symbol }) => symbol),
		['GSPC.INDX']
	);
});

test('a budget reset pauses the current cursor without consuming a page attempt', async () => {
	await watchlist.add('eodhd', 'AAPL');
	const job = await store.ensure(session);
	const lease = await store.claim(job.id);
	assert.ok(lease);
	const step = await store.next(job.id, lease.leaseToken);
	assert.ok(step);
	const reset = now + 500;
	const paused = await store.waitForBudget(job.id, lease.leaseToken, step, reset);
	assert.equal(paused?.status, 'retry');
	assert.equal(paused?.availableAt, reset);
	assert.equal(await store.claim(job.id), null);
	now = reset;
	const resumed = await store.claim(job.id);
	assert.ok(resumed);
	assert.deepEqual(await store.next(job.id, resumed.leaseToken), step);
});

test('fixture jobs use a separate snapshot and can only be claimed in fixture mode', async () => {
	await watchlist.add('eodhd', 'AAPL');
	const fixture = await store.ensure({ ...session, mode: 'fixture' });
	await watchlist.add('eodhd', 'MSFT');
	const live = await store.ensure(session);
	assert.notEqual(fixture.id, live.id);
	assert.equal(fixture.mode, 'fixture');
	assert.equal(live.mode, 'live');
	assert.equal((await store.listSymbols(fixture.id)).length, 1);
	assert.equal((await store.listSymbols(live.id)).length, 2);
	assert.deepEqual(
		(await store.listReady()).map((job) => job.id),
		[live.id]
	);
	assert.deepEqual(
		(await store.listReady({ mode: 'fixture' })).map((job) => job.id),
		[fixture.id]
	);
	assert.deepEqual(
		(await store.listRecent({ mode: 'fixture' })).map((job) => job.id),
		[fixture.id]
	);
	assert.equal((await store.listRecent()).length, 2);
	assert.equal(await store.claim(fixture.id), null);
	assert.equal(await store.claim(live.id, 'fixture'), null);
	assert.equal((await store.claim(fixture.id, 'fixture'))?.job.id, fixture.id);
});

test('only the current lease can advance a cursor and stale page results are discarded', async () => {
	await watchlist.add('eodhd', 'AAPL');
	const { id } = await store.ensure(session);
	assert.deepEqual(
		(await store.listReady()).map((job) => job.id),
		[id]
	);
	const claims = await Promise.all([store.claim(id), store.claim(id), store.claim(id)]);
	const current = claims.find(Boolean);
	assert.ok(current);
	assert.equal(claims.filter(Boolean).length, 1);
	assert.deepEqual(await store.listReady(), []);
	const first = await store.next(id, current.leaseToken);
	assert.deepEqual(first, { symbol: 'AAPL', cursor: null, pages: 0, attempts: 0 });
	assert.ok(first);
	const writes = await Promise.all([
		store.checkpoint(id, current.leaseToken, first, 'page+2/='),
		store.checkpoint(id, current.leaseToken, first, 'page+2/=')
	]);
	assert.equal(writes.filter(Boolean).length, 1);
	now += 75;
	assert.equal(await store.heartbeat(id, current.leaseToken), start + 175);
	now += 100;
	assert.deepEqual(
		(await store.listReady()).map((job) => job.id),
		[id]
	);
	const recovered = await store.claim(id);
	assert.ok(recovered);
	assert.notEqual(recovered.leaseToken, current.leaseToken);
	const second = await store.next(id, recovered.leaseToken);
	assert.deepEqual(second, { symbol: 'AAPL', cursor: 'page+2/=', pages: 1, attempts: 0 });
	assert.ok(second);
	assert.equal(await store.checkpoint(id, current.leaseToken, second, null), null);
	assert.equal(
		await store.fail(id, current.leaseToken, second, 'http_error', { retryable: true }),
		null
	);
	assert.equal(await store.release(id, current.leaseToken), null);
	assert.equal(
		(await store.checkpoint(id, recovered.leaseToken, second, null))?.status,
		'complete'
	);
	assert.equal(await store.claim(id), null);
});

test('page failures retry the saved cursor and exhaustion leaves other symbols runnable', async () => {
	await watchlist.add('eodhd', 'AAPL MSFT');
	const { id } = await store.ensure(session);
	const claim = await store.claim(id);
	assert.ok(claim);
	const first = await store.next(id, claim.leaseToken);
	assert.ok(first);
	await store.checkpoint(id, claim.leaseToken, first, 'page-2');
	const page = await store.next(id, claim.leaseToken);
	assert.ok(page);
	const retried = await store.fail(id, claim.leaseToken, page, 'rate_limited', {
		retryable: true,
		retryAfterMs: 60
	});
	assert.equal(retried?.status, 'retry');
	assert.equal(retried?.availableAt, start + 60);
	assert.equal(await store.claim(id), null);
	assert.deepEqual(await store.listReady(), []);
	now += 60;
	const resumed = await store.claim(id);
	assert.ok(resumed);
	const failedPage = await store.next(id, resumed.leaseToken);
	assert.deepEqual(failedPage, { symbol: 'AAPL', cursor: 'page-2', pages: 1, attempts: 1 });
	assert.ok(failedPage);
	assert.equal(
		(await store.fail(id, resumed.leaseToken, failedPage, 'http_error', { retryable: true }))
			?.status,
		'active'
	);
	const other = await store.next(id, resumed.leaseToken);
	assert.deepEqual(other, { symbol: 'MSFT', cursor: null, pages: 0, attempts: 0 });
	assert.ok(other);
	assert.equal((await store.checkpoint(id, resumed.leaseToken, other, null))?.status, 'partial');
	assert.equal((await store.get(id))?.status, 'partial');
	assert.deepEqual(await store.listReady(), []);
	assert.deepEqual(await store.listSymbols(id), [
		{
			symbol: 'AAPL',
			cursor: 'page-2',
			pages: 1,
			attempts: 2,
			status: 'failed',
			errorCode: 'http_error'
		},
		{ symbol: 'MSFT', cursor: null, pages: 1, attempts: 0, status: 'complete', errorCode: null }
	]);
});

test('a released lease can resume without charging an attempt and a permanent failure settles the job', async () => {
	await watchlist.add('eodhd', 'AAPL');
	const { id } = await store.ensure(session);
	const first = await store.claim(id);
	assert.ok(first);
	const step = await store.next(id, first.leaseToken);
	assert.ok(step);
	assert.equal((await store.release(id, first.leaseToken))?.status, 'queued');
	const resumed = await store.claim(id);
	assert.ok(resumed);
	assert.deepEqual(await store.next(id, resumed.leaseToken), step);
	assert.equal(
		(await store.fail(id, resumed.leaseToken, step, 'authentication', { retryable: false }))
			?.status,
		'failed'
	);
	assert.equal(await store.claim(id), null);
});
