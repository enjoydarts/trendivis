import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	MarketIndexStore,
	type MarketIndexRow
} from '../../apps/web/src/lib/server/market-index-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default {}',
	d1Databases: ['DB'],
	r2Buckets: ['BUCKET']
});
let store: MarketIndexStore;
const now = Date.parse('2026-11-03T22:00:00Z');
const rows: MarketIndexRow[] = [
	{ code: 'SPX', open: 6800, high: 6820, low: 6790, close: 6810 },
	{ code: 'VIX', open: null, high: 22, low: 18, close: -1 }
];

before(async () => {
	const db = await runtime.getD1Database('DB');
	const migration = await readFile(
		new URL('../../migrations/089_market_index_captures.sql', import.meta.url),
		'utf8'
	);
	await db.batch(
		migration
			.split(';')
			.filter((statement) => statement.trim())
			.map((statement) => db.prepare(statement))
	);
	store = new MarketIndexStore(db, (await runtime.getR2Bucket('BUCKET')) as unknown as R2Bucket, {
		leaseMs: 100
	});
});

after(() => runtime.dispose());

test('claims are exclusive per provider and date; completion archives all rows and is not reclaimed', async () => {
	const [first, competing] = await Promise.all([
		store.claim('eodhd', '2026-11-03', now),
		store.claim('eodhd', '2026-11-03', now)
	]);
	assert.equal([first, competing].filter(Boolean).length, 1);
	const token = first ?? competing;
	assert.ok(token);
	const independentToken = await store.claim('jquants', '2026-11-03', now);
	assert.ok(independentToken);
	assert.equal(await store.claim('jquants', '2026-11-03', now + 1), null);
	assert.equal(await store.save('eodhd', '2026-11-03', token, rows, now + 1), true);
	assert.equal(
		await store.save('eodhd', '2026-11-03', token, [{ ...rows[0], close: 9999 }], now + 2),
		false
	);
	assert.equal(await store.claim('eodhd', '2026-11-03', now + 200), null);
	assert.deepEqual(await store.read('eodhd', '2026-11-03'), { date: '2026-11-03', rows });
	assert.deepEqual(await store.readLatest('eodhd'), { date: '2026-11-03', rows });
});

test('defer honors retry time and expired leases fence stale archive writes', async () => {
	const token = await store.claim('eodhd', '2026-11-04', now);
	assert.ok(token);
	await store.defer('eodhd', '2026-11-04', token, now + 500, now + 1);
	assert.equal(await store.claim('eodhd', '2026-11-04', now + 499), null);
	const retryToken = await store.claim('eodhd', '2026-11-04', now + 500);
	assert.ok(retryToken);
	assert.equal(await store.save('eodhd', '2026-11-04', token, rows, now + 501), false);
	await assert.rejects(
		store.save('eodhd', '2026-11-04', retryToken, [], now + 501),
		/Empty market index capture/
	);
	assert.equal(await store.save('eodhd', '2026-11-04', retryToken, rows, now + 501), true);
	assert.deepEqual(await store.readLatest('eodhd'), { date: '2026-11-04', rows });
});

test('provider captures stay independent and invalid row payloads are rejected', async () => {
	const token = await store.claim('jquants', '2026-11-05', now);
	assert.ok(token);
	await assert.rejects(
		store.save('jquants', '2026-11-05', token, [{ ...rows[0], close: Number.NaN }], now + 1),
		/Invalid market index close/
	);
	assert.equal(await store.readLatest('jquants'), null);
	assert.equal(await store.read('eodhd', '2026-11-05'), null);
});
