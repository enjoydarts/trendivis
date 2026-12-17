import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketIndexPreparedStore } from '../../apps/web/src/lib/server/market-index-prepared.ts';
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
let DB: D1Database;
let bucket: R2Bucket;
let source: MarketIndexStore;

before(async () => {
	DB = await runtime.getD1Database('DB');
	bucket = (await runtime.getR2Bucket('BUCKET')) as unknown as R2Bucket;
	const migration = await readFile(
		new URL('../../migrations/089_market_index_captures.sql', import.meta.url),
		'utf8'
	);
	await DB.batch(
		migration
			.split(';')
			.filter((statement) => statement.trim())
			.map((statement) => DB.prepare(statement))
	);
	source = new MarketIndexStore(DB, bucket);
});

after(() => runtime.dispose());

async function save(date: string, rows: MarketIndexRow[]) {
	const now = Date.parse(`${date}T22:00:00.000Z`);
	const token = await source.claim('eodhd', date, now);
	assert.ok(token);
	assert.equal(await source.save('eodhd', date, token, rows, now), true);
}

const sox = (close: number, code = 'SOX'): MarketIndexRow => ({
	code,
	open: close - 10,
	high: close + 20,
	low: close - 30,
	close
});

test('prepares all monthly shards once and serves chart reads only from the prepared shard', async () => {
	await save('2026-12-01', [sox(6801, 'SOX.INDX'), sox(7000, 'GSPC')]);
	await save('2026-12-03', [sox(6810), sox(7010, 'GSPC')]);
	await save('2026-12-30', [sox(6820), sox(7020, 'GSPC'), sox(100, 'NDX'), sox(6830, 'SOX.INDX')]);

	const sourceReads: string[] = [];
	const countingBucket = {
		get(key: string) {
			if (key.startsWith('market-index-captures/')) sourceReads.push(key);
			return bucket.get(key);
		},
		put(key: string, value: string | ArrayBuffer | ArrayBufferView, options?: R2PutOptions) {
			return bucket.put(key, value, options);
		},
		list(options?: R2ListOptions) {
			return bucket.list(options);
		}
	} as unknown as R2Bucket;
	const prepared = new MarketIndexPreparedStore(DB, countingBucket);
	assert.deepEqual(await prepared.prepareMonth('eodhd', '2026-12'), {
		status: 'prepared',
		bars: 8
	});
	assert.equal(sourceReads.length, 3);
	const objects = await bucket.list({ prefix: 'market-index-prepared/v1/eodhd/2026-12/' });
	assert.equal(objects.objects.length, 33);
	assert.ok(objects.objects.some(({ key }) => key.endsWith('/_prepared.json')));

	const afterFirstPrepare = sourceReads.length;
	assert.deepEqual(await prepared.prepareMonth('eodhd', '2026-12'), {
		status: 'unchanged',
		bars: 8
	});
	assert.equal(sourceReads.length, afterFirstPrepare, 'ready marker skips canonical archive reads');

	const history = await prepared.readSeries('eodhd', 'SOX');
	assert.ok(history);
	assert.deepEqual(
		history.bars.map(({ session, close }) => ({ session, close })),
		[
			{ session: '2026-12-01', close: 6801 },
			{ session: '2026-12-03', close: 6810 },
			{ session: '2026-12-30', close: 6820 }
		]
	);
	assert.equal(history.bars[0]?.availableAt, '2026-12-01T22:00:00.000Z');
	assert.equal(history.bars.at(-1)?.availableAt, '2026-12-30T22:00:00.000Z');
	assert.equal(
		sourceReads.length,
		afterFirstPrepare,
		'chart reads never fetch canonical daily archives'
	);

	await save('2026-12-02', [sox(6805)]);
	const [refreshA, refreshB] = await Promise.all([
		prepared.prepareMonth('eodhd', '2026-12'),
		prepared.prepareMonth('eodhd', '2026-12')
	]);
	assert.deepEqual([refreshA.status, refreshB.status].sort(), ['prepared', 'prepared']);
	assert.equal(refreshA.bars, 9);
	assert.equal(refreshB.bars, 9);
	assert.ok(
		sourceReads.length - afterFirstPrepare === 4 || sourceReads.length - afterFirstPrepare === 8,
		'concurrent preparation reads one or two complete source snapshots'
	);
	const refreshed = await prepared.readSeries('eodhd', 'SOX', '2026-12-03');
	assert.ok(refreshed);
	assert.deepEqual(
		refreshed.bars.map(({ session }) => session),
		['2026-12-01', '2026-12-02', '2026-12-03']
	);
	assert.equal(refreshed.bars.at(-1)?.close, 6810);

	await save('2027-01-02', [sox(6900)]);
	const whileNextMonthUnprepared = await prepared.readSeries('eodhd', 'SOX');
	assert.ok(whileNextMonthUnprepared);
	assert.equal(whileNextMonthUnprepared.bars.at(-1)?.session, '2026-12-30');
	assert.equal(whileNextMonthUnprepared.bars.at(-1)?.close, 6820);
});
