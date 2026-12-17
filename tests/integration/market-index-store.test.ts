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
let bucket: R2Bucket;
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
	bucket = (await runtime.getR2Bucket('BUCKET')) as unknown as R2Bucket;
	store = new MarketIndexStore(db, bucket, {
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

test('readSeries caches monthly shards and invalidates when an older capture is completed', async () => {
	const captures: [string, MarketIndexRow[]][] = [
		['2025-12-15', [{ code: 'TESTSERIES', open: null, high: null, low: null, close: -1 }]],
		['2026-01-15', [{ code: 'TESTSERIES.INDX', open: 10, high: 12, low: 9, close: 11 }]],
		[
			'2026-02-10',
			[
				{ code: 'TESTSERIES', open: 11, high: 13, low: 10, close: 12 },
				{ code: 'OTHER', open: 20, high: 22, low: 19, close: 21 }
			]
		]
	];
	for (const [date, captureRows] of captures) {
		const at = Date.parse(`${date}T22:00:00.000Z`);
		const token = await store.claim('eodhd', date, at);
		assert.ok(token);
		assert.equal(await store.save('eodhd', date, token, captureRows, at), true);
	}

	const db = await runtime.getD1Database('DB');
	const reads: string[] = [];
	const countingBucket = {
		get(key: string) {
			reads.push(key);
			return bucket.get(key);
		},
		put(key: string, value: string | ArrayBuffer | ArrayBufferView, options?: R2PutOptions) {
			return bucket.put(key, value, options);
		}
	} as unknown as R2Bucket;
	const seriesStore = new MarketIndexStore(db, countingBucket);
	const first = await seriesStore.readSeries('eodhd', 'TESTSERIES.INDX', '2026-02-10');
	assert.ok(first);
	assert.deepEqual(
		first.bars.map(({ session, code, close }) => ({ session, code, close })),
		[
			{ session: '2025-12-15', code: 'TESTSERIES', close: -1 },
			{ session: '2026-01-15', code: 'TESTSERIES', close: 11 },
			{ session: '2026-02-10', code: 'TESTSERIES', close: 12 }
		]
	);
	assert.equal(first.bars[0]?.open, null);
	assert.equal(first.lastObservedAt, '2026-02-10T22:00:00.000Z');
	assert.equal(reads.filter((key) => key.startsWith('market-index-captures/')).length, 3);
	assert.equal(reads.filter((key) => key.startsWith('market-index-series/')).length, 3);

	reads.length = 0;
	assert.deepEqual(await seriesStore.readSeries('eodhd', 'TESTSERIES', '2026-02-10'), first);
	assert.equal(reads.filter((key) => key.startsWith('market-index-captures/')).length, 0);
	assert.equal(reads.filter((key) => key.startsWith('market-index-series/')).length, 3);

	const insertedDate = '2026-01-05';
	const insertedAt = Date.parse(`${insertedDate}T22:00:00.000Z`);
	const insertedToken = await store.claim('eodhd', insertedDate, insertedAt);
	assert.ok(insertedToken);
	assert.equal(
		await store.save(
			'eodhd',
			insertedDate,
			insertedToken,
			[{ code: 'TESTSERIES.INDX', open: 9, high: 11, low: 8, close: 10 }],
			insertedAt
		),
		true
	);
	reads.length = 0;
	const refreshed = await seriesStore.readSeries('eodhd', 'TESTSERIES', '2026-02-10');
	assert.ok(refreshed);
	assert.deepEqual(
		refreshed.bars.map(({ session }) => session),
		['2025-12-15', '2026-01-05', '2026-01-15', '2026-02-10']
	);
	assert.equal(reads.filter((key) => key.startsWith('market-index-captures/')).length, 2);
	assert.equal(reads.filter((key) => key.startsWith('market-index-series/')).length, 3);

	const latest = await store.readSeries('eodhd', 'TESTSERIES');
	assert.ok(latest);
	assert.equal(latest.bars.at(-1)?.session, '2026-02-10');
});

test('readSeriesPreview reads at most five latest captures and honors a historical through date', async () => {
	for (let day = 1; day <= 6; day++) {
		const date = `2026-12-${String(day).padStart(2, '0')}`;
		const at = Date.parse(`${date}T22:00:00.000Z`);
		const token = await store.claim('eodhd', date, at);
		assert.ok(token);
		const captureRows: MarketIndexRow[] = [
			{ code: 'PREVIEW.INDX', open: null, high: null, low: null, close: day }
		];
		if (day === 6) {
			captureRows.push({ code: 'PREVIEW', open: 10, high: null, low: 8, close: 99 });
		}
		assert.equal(await store.save('eodhd', date, token, captureRows, at), true);
	}

	const db = await runtime.getD1Database('DB');
	const reads: string[] = [];
	const countingBucket = {
		get(key: string) {
			reads.push(key);
			return bucket.get(key);
		}
	} as unknown as R2Bucket;
	const previewStore = new MarketIndexStore(db, countingBucket);
	const latest = await previewStore.readSeriesPreview('eodhd', 'PREVIEW.INDX');
	assert.ok(latest);
	assert.deepEqual(
		latest.bars.map(({ session, close }) => ({ session, close })),
		[
			{ session: '2026-12-02', close: 2 },
			{ session: '2026-12-03', close: 3 },
			{ session: '2026-12-04', close: 4 },
			{ session: '2026-12-05', close: 5 },
			{ session: '2026-12-06', close: 99 }
		]
	);
	assert.equal(latest.bars.at(-1)?.open, 10);
	assert.equal(latest.bars.at(-1)?.high, null);
	assert.equal(latest.bars.at(-1)?.low, 8);
	assert.equal(latest.lastObservedAt, '2026-12-06T22:00:00.000Z');
	assert.equal(reads.length, 5);
	assert.ok(reads.every((key) => key.startsWith('market-index-captures/')));

	reads.length = 0;
	const historical = await previewStore.readSeriesPreview('eodhd', 'PREVIEW', '2026-12-04');
	assert.ok(historical);
	assert.deepEqual(
		historical.bars.map(({ session }) => session),
		['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
	);
	assert.equal(historical.bars.at(-1)?.close, 4);
	assert.equal(historical.lastObservedAt, '2026-12-04T22:00:00.000Z');
	assert.equal(reads.length, 5);
});
