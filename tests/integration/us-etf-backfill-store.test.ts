import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { UsEtfBackfillStore } from '../../apps/web/src/lib/server/insights/us-etf-backfill-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;

before(async () => {
	db = await runtime.getD1Database('DB');
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	const sql = await readFile(
		new URL('../../migrations/078_us_etf_backfill.sql', import.meta.url),
		'utf8'
	);
	await db.batch(
		sql
			.split(';')
			.filter((part) => part.trim())
			.map((part) => db.prepare(part))
	);
});

after(async () => runtime.dispose());

test('ETF backfill freezes roster, respects active leases, and stores immutable completed captures', async () => {
	const store = new UsEtfBackfillStore(db, history);
	const session = '2026-12-11';
	const listing = {
		symbol: 'EXAM',
		name: 'Example ETF',
		venue: 'NYSE' as const,
		etfVenue: 'NYSE Arca',
		asset: 'etf' as const,
		identity: 'EXAM.NYSE',
		securityId: 'EXAM.NYSE'
	};
	await store.ensureJob(session, [listing], `${session}T22:00:00.000Z`, 1000);
	await store.ensureJob(session, [listing], `${session}T22:00:00.000Z`, 1001);
	await assert.rejects(
		store.ensureJob(
			session,
			[{ ...listing, name: 'Changed roster' }],
			`${session}T22:00:00.000Z`,
			1002
		),
		/roster changed/
	);

	const first = await store.claimNext(session, 'worker-1', 2000, 100);
	assert.equal(first?.securityId, listing.securityId);
	assert.equal(await store.claimNext(session, 'worker-2', 2050, 100), null);
	await store.failSymbol(session, 'worker-1', listing.securityId, 'temporary', true, 2100);
	assert.equal(await store.claimNext(session, 'worker-2', 3000, 100), null);
	const retry = await store.claimNext(session, 'worker-2', 20_000, 100);
	assert.equal(retry?.attempts, 2);

	const capture = {
		symbol: listing.symbol,
		from: '2025-12-11',
		to: session,
		bars: [{ session, close: 100, volume: 500 }],
		splits: []
	};
	const rawBytes = new TextEncoder().encode(JSON.stringify(capture));
	assert.equal(
		await store.completeSymbol(
			session,
			'worker-2',
			listing.securityId,
			{
				recentRows: { bars: [{ date: session, close: 100, volume: 500 }], splits: [] },
				rawBytes,
				hasData: true
			},
			21_000
		),
		true
	);
	const job = await store.getLatestJob();
	assert.deepEqual(
		{ status: job?.status, completeCount: job?.completeCount, queuedCount: job?.queuedCount },
		{ status: 'complete', completeCount: 1, queuedCount: 0 }
	);
	const saved = await db
		.prepare(
			'SELECT raw_object_key AS objectKey,recent_json AS recentJson FROM insights_us_etf_backfill_symbols WHERE session_date=? AND security_id=?'
		)
		.bind(session, listing.securityId)
		.first<{ objectKey: string; recentJson: string }>();
	assert.match(
		saved?.objectKey ?? '',
		new RegExp(`^insights/us-universe/${session}/EXAM/[a-f0-9]{64}\\.json$`)
	);
	assert.equal(JSON.parse(saved?.recentJson ?? '{}').asset, 'etf');
	assert.equal(await store.claimNext(session, 'worker-3', 22_000), null);
});
