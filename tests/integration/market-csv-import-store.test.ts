import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketCsvImportStore } from '../../apps/web/src/lib/server/market-csv-import-store.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default {}',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let store: MarketCsvImportStore;
const now = Date.parse('2026-09-01T06:00:00Z');
const metadata = {
	market: 'US',
	mic: 'XNAS',
	asset: 'stock',
	basis: 'raw',
	volumeBasis: 'raw'
} as const;
const dates = ['2026-08-20', '2026-08-21'];
const csv = (close = 103, symbol = 'AAPL') =>
	new TextEncoder().encode(
		`symbol,date,open,high,low,close,volume\n${symbol},${dates[0]},100,110,90,${close},0\n${symbol},${dates[1]},104,115,95,107,\n`
	);
const createPreview = (bytes: Uint8Array) => store.preview(bytes, metadata, now);
const prefix = 'market-data/csv/v1/';

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const file of ['010_market_import.sql', '058_market_csv_import.sql']) {
		const migration = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			migration
				.split(';')
				.filter((sql) => sql.trim())
				.map((sql) => db.prepare(sql))
		);
	}
	store = new MarketCsvImportStore(db, bucket);
});
after(() => runtime.dispose());

test('preview hides uncommitted prices, isolates native tickers and does not create R2 artifacts', async () => {
	await db
		.prepare(
			`INSERT INTO market_instruments VALUES ('eodhd:US:AAPL', 'eodhd', 'US', 'AAPL', '{}', '2026-08-21')`
		)
		.run();
	const preview = await createPreview(csv());
	assert.deepEqual(preview.counts, { new: 2, unchanged: 0, corrected: 0 });
	assert.equal(preview.metadata.timezone, 'America/New_York');
	assert.equal((await store.listInstruments()).total, 0);
	assert.equal(await store.history(`csv:${preview.datasetId}:AAPL`), null);
	assert.equal((await bucket.list({ prefix })).objects.length, 0);
	const [receipt, simultaneous] = await Promise.all([
		store.commit(preview.previewId, csv(), false, now),
		store.commit(preview.previewId, csv(), false, now)
	]);
	assert.deepEqual(receipt, simultaneous);
	const [id] = receipt.instrumentIds;
	assert.equal(id, `csv:${preview.datasetId}:AAPL`);
	assert.equal(await store.history('eodhd:US:AAPL'), null);
	assert.equal(
		(await store.listInstruments({ market: 'US', search: 'aap' })).instruments[0].id,
		id
	);
	assert.equal((await db.prepare('SELECT count(*) AS n FROM market_import_jobs').first())?.n, 0);
	const history = await store.history(id);
	assert.ok(history);
	assert.equal(history.bars[0].availableAt, receipt.committedAt);
	assert.equal(history.bars[0].volume, 0);
	assert.equal(history.bars[1].volume, null);
	assert.equal(history.bars[1].adjustedClose, null);
});

test('identical JP symbols with separate adjustments stay isolated from verified history', async () => {
	await db
		.prepare(
			`INSERT INTO market_instruments VALUES ('jquants:72030', 'jquants', 'JP', '72030', '{}', '2026-08-21')`
		)
		.run();
	const bytes = csv(104, '72030');
	const raw = await store.preview(bytes, { ...metadata, market: 'JP', mic: 'XTKS' }, now);
	const adjusted = await store.preview(
		bytes,
		{
			...metadata,
			market: 'JP',
			mic: 'XTKS',
			basis: 'split_adjusted'
		},
		now
	);
	assert.notEqual(adjusted.datasetId, raw.datasetId);
	await store.commit(raw.previewId, bytes, false, now);
	await store.commit(adjusted.previewId, bytes, false, now);
	const list = await store.listInstruments({ market: 'JP', search: '72030', limit: 5 });
	assert.equal(list.total, 2);
	assert.deepEqual(
		new Set(list.instruments.map(({ csvMetadata }) => csvMetadata.basis)),
		new Set(['raw', 'split_adjusted'])
	);
	const native = new MarketImportStore(db, bucket);
	const notBefore = '2026-08-20T00:00:00.000Z';
	for (const instrument of list.instruments) {
		assert.equal(
			await native.historicalHistoryAt(
				instrument.id,
				[{ session: dates[0], notBefore }],
				new Date(now).toISOString()
			),
			null
		);
		assert.equal((await store.history(instrument.id))?.metadata.currency, 'JPY');
	}
});

test('concurrent generation claims reject stale previews and consumed retries preserve original receipt', async () => {
	const base = await createPreview(csv(102, 'RACE'));
	const before = await store.commit(base.previewId, csv(102, 'RACE'), false, now);
	const a = await createPreview(csv(101, 'RACE'));
	const b = await createPreview(csv(105, 'RACE'));
	await assert.rejects(store.commit(a.previewId, csv(105, 'RACE'), true, now), {
		code: 'preview_file_changed'
	});
	await assert.rejects(store.commit(a.previewId, csv(101, 'RACE'), false, now), {
		code: 'corrections_required'
	});
	const contenders = [
		[a.previewId, csv(101, 'RACE')],
		[b.previewId, csv(105, 'RACE')]
	] as const;
	const outcomes = await Promise.allSettled(
		contenders.map(([id, bytes]) => store.commit(id, bytes, true, now))
	);
	assert.equal(outcomes.filter(({ status }) => status === 'rejected').length, 1);
	const rejected = outcomes.find(({ status }) => status === 'rejected');
	assert.equal(rejected?.status, 'rejected');
	assert.equal(rejected.reason.code, 'stale_preview');
	const winner = outcomes.findIndex(({ status }) => status === 'fulfilled');
	const [id, bytes] = contenders[winner];
	const restore = await createPreview(csv(102, 'RACE'));
	const restored = await store.commit(restore.previewId, csv(102, 'RACE'), true, now);
	const original = outcomes[winner];
	assert.equal(original.status, 'fulfilled');
	assert.deepEqual(
		await Promise.all([store.commit(id, bytes, true, now), store.commit(id, bytes, true, now)]),
		[original.value, original.value]
	);
	const read = await store.history(before.instrumentIds[0]);
	assert.equal(read?.bars[0].close, 102);
	assert.equal(read?.bars[0].availableAt, restored.committedAt);
	assert.equal(read?.bars[1].availableAt, before.committedAt);
	const count = async (table: 'market_csv_revisions' | 'market_csv_observations') =>
		db
			.prepare(`SELECT count(*) AS n FROM ${table} WHERE instrument_id = ? AND session = ?`)
			.bind(before.instrumentIds[0], dates[0])
			.first<number>('n');
	assert.equal(await count('market_csv_revisions'), 2);
	assert.equal(await count('market_csv_observations'), 3);
	const originalSource = await db
		.prepare(
			`SELECT r.first_available_at, r.bar_offset, i.artifact_hash
		FROM market_csv_revisions r JOIN market_csv_imports i ON i.import_id = r.first_import_id
		WHERE r.instrument_id = ? AND r.session = ? AND r.first_import_id = ?`
		)
		.bind(before.instrumentIds[0], dates[0], before.importId)
		.first<{ first_available_at: string; bar_offset: number; artifact_hash: string }>();
	assert.ok(originalSource);
	assert.equal(originalSource.first_available_at, before.committedAt);
	const source = await bucket.get(`${prefix}${originalSource.artifact_hash}.json`);
	assert.ok(source);
	const artifact = JSON.parse(await source.text()) as { rows: { close: number }[] };
	assert.equal(artifact.rows[originalSource.bar_offset].close, 102);

	const keys = (await bucket.list({ prefix })).objects.map((object) => object.key);
	const unchanged = await store.preview(csv(102, 'RACE'), metadata, now);
	const noOp = await store.commit(unchanged.previewId, csv(102, 'RACE'), false, now);
	assert.deepEqual(noOp.counts, { new: 0, unchanged: 2, corrected: 0 });
	assert.equal(await count('market_csv_observations'), 3);
	assert.deepEqual(
		(await bucket.list({ prefix })).objects.map((object) => object.key),
		keys
	);
	assert.equal(
		await db
			.prepare('SELECT generation FROM market_csv_datasets WHERE dataset_id = ?')
			.bind(noOp.datasetId)
			.first('generation'),
		4
	);
});

test('failed R2 stage and expired previews cannot publish chart rows', async () => {
	const bytes = csv(104, 'FAILED');
	const preview = await createPreview(bytes);
	const failedStore = new MarketCsvImportStore(db, {
		get: (key) => bucket.get(key),
		put: async () => {
			throw new Error('R2 unavailable');
		}
	});
	await assert.rejects(failedStore.commit(preview.previewId, bytes, false, now), /R2 unavailable/);
	assert.equal(await store.history(`csv:${preview.datasetId}:FAILED`), null);
	await db
		.prepare(
			`UPDATE market_csv_previews SET expires_at = '2000-01-01T00:00:00.000Z' WHERE preview_id = ?`
		)
		.bind(preview.previewId)
		.run();
	await assert.rejects(store.commit(preview.previewId, bytes, false, now), {
		code: 'preview_expired'
	});
});

test('chart rejects a tampered artifact offset and validates its content hash', async () => {
	const bytes = csv(106, 'CORRUPT');
	const preview = await createPreview(bytes);
	const receipt = await store.commit(preview.previewId, bytes, false, now);
	const [id] = receipt.instrumentIds;
	await db
		.prepare(
			'UPDATE market_csv_observations SET bar_offset = 1 WHERE instrument_id = ? AND session = ?'
		)
		.bind(id, dates[0])
		.run();
	await assert.rejects(store.history(id), /index|offset/i);
	const hash = await db
		.prepare('SELECT artifact_hash FROM market_csv_imports WHERE import_id = ?')
		.bind(receipt.importId)
		.first<string>('artifact_hash');
	await bucket.put(`${prefix}${hash}.json`, 'tampered synthetic payload');
	await assert.rejects(store.history(id), /hash/i);
});
