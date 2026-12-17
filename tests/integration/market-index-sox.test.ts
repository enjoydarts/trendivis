import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { syncNativeSoxIndex } from '../../apps/web/src/lib/server/market-index-sox.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketIndexStore } from '../../apps/web/src/lib/server/market-index-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default {}',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let DB: D1Database;
let HISTORY: R2Bucket;
let source: MarketIndexStore;

before(async () => {
	DB = await runtime.getD1Database('DB');
	HISTORY = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const name of [
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'089_market_index_captures.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
		await DB.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => DB.prepare(statement))
		);
	}
	source = new MarketIndexStore(DB, HISTORY);
});

after(() => runtime.dispose());

async function capture(date: string, rows: Parameters<MarketIndexStore['save']>[3]) {
	const at = Date.parse(`${date}T22:00:00.000Z`);
	const token = await source.claim('eodhd', date, at);
	assert.ok(token);
	assert.equal(await source.save('eodhd', date, token, rows, at), true);
}

test('projects archived SOX bars into native history with faithful OHLC and deterministic retries', async () => {
	await capture('2026-12-01', [{ code: 'SOX', open: 6800, high: 6850, low: 6780, close: 6830 }]);
	await capture('2026-12-02', [{ code: 'SOX', open: null, high: 6860, low: 6800, close: 6840 }]);
	await capture('2026-12-03', [{ code: 'SOX', open: 6830, high: 6900, low: 6820, close: 6880 }]);
	await capture('2026-12-04', [{ code: 'SOX', open: 6880, high: 6800, low: 6870, close: 6890 }]);

	const env = { DB, HISTORY };
	const first = await syncNativeSoxIndex(env, '2026-12-01', 'day');
	assert.ok(first);
	assert.equal(first.instrument.id, 'eodhd:INDX:SOX');
	assert.equal(first.instrument.symbol, 'SOX.INDX');
	assert.equal(first.instrument.asset, 'index');
	assert.equal(first.received, 1);
	assert.equal(first.stored, 1);
	const retry = await syncNativeSoxIndex(env, '2026-12-01', 'day');
	assert.ok(retry);
	assert.equal(retry.id, first.id);
	assert.equal(await syncNativeSoxIndex(env, '2026-12-02', 'day'), null);
	const third = await syncNativeSoxIndex(env, '2026-12-03', 'day');
	assert.ok(third);
	assert.equal(third.stored, 1);

	const history = new MarketImportStore(DB, HISTORY);
	const imported = await history.history('eodhd:INDX:SOX', 20, {
		from: '2026-12-01',
		to: '2026-12-03'
	});
	assert.ok(imported);
	assert.deepEqual(
		imported.bars.map(
			({ session, open, high, low, close, volume, adjustedClose, availableAt }) => ({
				session,
				open,
				high,
				low,
				close,
				volume,
				adjustedClose,
				availableAt
			})
		),
		[
			{
				session: '2026-12-01',
				open: 6800,
				high: 6850,
				low: 6780,
				close: 6830,
				volume: null,
				adjustedClose: null,
				availableAt: '2026-12-01T22:00:00.000Z'
			},
			{
				session: '2026-12-03',
				open: 6830,
				high: 6900,
				low: 6820,
				close: 6880,
				volume: null,
				adjustedClose: null,
				availableAt: '2026-12-03T22:00:00.000Z'
			}
		]
	);
	assert.equal(imported.instrument.id, 'eodhd:INDX:SOX');

	const archives = await DB.prepare(
		"SELECT COUNT(*) AS count FROM market_history_archives WHERE instrument_id='eodhd:INDX:SOX'"
	).first<{ count: number }>();
	assert.equal(archives?.count, 2);

	const bulk = await syncNativeSoxIndex(env, '2026-12-04', 'history');
	assert.ok(bulk);
	assert.equal(bulk.from, '2026-12-01');
	assert.equal(bulk.to, '2026-12-03');
	const bulkRetry = await syncNativeSoxIndex(env, '2026-12-04', 'history');
	assert.ok(bulkRetry);
	assert.equal(bulkRetry.id, bulk.id);
	assert.equal(bulkRetry.received, 2);
});
