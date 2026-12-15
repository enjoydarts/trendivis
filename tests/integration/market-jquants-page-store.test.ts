import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { Bar, Instrument } from '@trendivis/contracts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['PAGES']
});
const date = '2026-05-12';
const observedAt = '2026-05-12T09:00:00.000Z';
const later = '2026-05-12T09:01:00.000Z';
const scope = { jobId: 'jp-live-run', sessionDate: date };
const leaseToken = 'active-lease';
const master = { ...scope, phase: 'master', cursor: null, leaseToken, observedAt } as const;
const prices = { ...scope, phase: 'prices', cursor: null, leaseToken, observedAt } as const;
const instrument: Instrument = {
	id: 'jquants:706A0',
	provider: 'jquants',
	symbol: '706A0',
	name: 'Example Industries',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};
const bar: Bar = {
	session: date,
	open: 125,
	high: 128,
	low: 122,
	close: 126,
	volume: 800,
	adjustedClose: null,
	adjustment: { factor: 0.5, kind: 'split' },
	availableAt: later,
	basis: 'raw',
	revision: 'mock-revision'
};
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let store: MarketJQuantsPageStore;
let now: number;

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('PAGES');
	for (const filename of [
		'014_market_daily_scans.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'080_market_jquants_compact_master.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${filename}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	store = new MarketJQuantsPageStore(db, bucket, { now: () => now });
});

beforeEach(async () => {
	now = Date.parse('2026-05-12T10:00:00.000Z');
	await db.batch([
		db.prepare('DELETE FROM market_daily_scans'),
		db
			.prepare(
				`INSERT INTO market_daily_scans
				 (id, mode, provider, exchange, session_date, status, available_at, lease_token)
				 VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?),
				 ('jp-fixture', 'fixture', 'jquants', 'JP', ?, 'active', ?, ?)`
			)
			.bind(scope.jobId, date, now + 10, leaseToken, date, now + 10, leaseToken)
	]);
	for (const object of (await bucket.list()).objects) await bucket.delete(object.key);
});

after(async () => runtime.dispose());

test('recovers each durable checkpoint and keeps source rows in scoped, verified R2 objects', async () => {
	const masterRows = [
		{ code: instrument.symbol, instrument },
		{ code: '89730', instrument: null }
	];
	const masterPart = await store.savePage({ ...master, items: masterRows, nextCursor: null });
	assert.deepEqual(await store.getPage(master), masterPart);
	assert.equal(masterPart.rowCount, 2);
	assert.equal(masterPart.skipped, 1);
	assert.equal(masterPart.ordinal, 1);
	assert.match(
		masterPart.key,
		/^market-data\/jquants\/v1\/jp-live-run\/2026-05-12\/master\/[a-f0-9]{64}\.json$/
	);
	assert.deepEqual((await store.readPart(masterPart)).items, masterRows);
	const rawRows = [
		{ code: '12340', bar: { ...bar, revision: 'other-revision' } },
		{ code: instrument.symbol, bar }
	];
	const rawPart = await store.savePage({
		...prices,
		observedAt: later,
		items: rawRows,
		skipped: 2,
		nextCursor: null
	});
	assert.deepEqual(await store.listParts(scope, 'master'), [masterPart]);
	assert.deepEqual(await store.listParts(scope, 'prices'), [rawPart]);
	assert.deepEqual(await store.getPage(prices), rawPart);
	assert.equal(rawPart.rowCount, 4);
	assert.equal(rawPart.skipped, 2);
	assert.equal(rawPart.observedAt, later);
	assert.deepEqual((await store.readPart(rawPart)).items, rawRows);
	const metadata = await db.prepare('SELECT * FROM market_jquants_pages').all();
	assert.doesNotMatch(JSON.stringify(metadata.results), /706A0|Example Industries|mock-revision/);
	assert.deepEqual(
		(
			await db
				.prepare('SELECT code, instrument_json FROM market_jquants_master_entries ORDER BY code')
				.all()
		).results,
		[
			{ code: '706A0', instrument_json: JSON.stringify(instrument) },
			{ code: '89730', instrument_json: null }
		]
	);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS count FROM market_jquants_master_entry_refs')
			.first('count'),
		2
	);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS count FROM market_jquants_instrument_catalog')
			.first('count'),
		1
	);
	assert.deepEqual(
		(
			await db
				.prepare(
					'SELECT code, revision, item_offset FROM market_jquants_price_entries ORDER BY code'
				)
				.all()
		).results,
		[
			{ code: '12340', revision: 'other-revision', item_offset: 0 },
			{ code: '706A0', revision: 'mock-revision', item_offset: 1 }
		]
	);
	await bucket.put(rawPart.key, 'damaged');
	await assert.rejects(store.readPart(rawPart), /corrupt/i);
});

test('does not commit a checkpoint or advance its cursor when an issue repeats across pages', async () => {
	const first = await store.savePage({
		...master,
		items: [{ code: instrument.symbol, instrument: null }],
		nextCursor: 'next'
	});
	const second = { ...master, cursor: 'next', observedAt: later, nextCursor: null };
	await assert.rejects(
		store.savePage({
			...second,
			items: [
				{ code: '12340', instrument: null },
				{ code: instrument.symbol, instrument }
			]
		}),
		/unique/i
	);
	assert.equal(await store.getPage(second), null);
	assert.deepEqual(await store.listParts(scope, 'master'), [first]);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_jquants_master_entries').first('count'),
		1
	);
	assert.equal((await store.savePage({ ...second, items: [] })).ordinal, 2);
});

test('indexes a whole-market master page with multibyte listing names', async () => {
	const name = '試験工業'.repeat(30);
	const items = Array.from({ length: 4_000 }, (_, offset) => {
		const code = `${1000 + offset}0`;
		return { code, instrument: { ...instrument, id: `jquants:${code}`, symbol: code, name } };
	});
	const part = await store.savePage({ ...master, items, nextCursor: null });
	assert.equal(part.rowCount, 4_000);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_jquants_master_entries').first('count'),
		4_000
	);
	assert.equal(
		await db
			.prepare(
				"SELECT json_extract(instrument_json, '$.name') AS name FROM market_jquants_master_entries WHERE code = '49990'"
			)
			.first('name'),
		name
	);
});

test('deduplicates unchanged instrument metadata across dated master snapshots', async () => {
	const secondJob = 'jp-live-run-next';
	await store.savePage({
		...master,
		items: [{ code: instrument.symbol, instrument }],
		nextCursor: null
	});
	now = Date.parse('2026-05-13T10:00:00.000Z');
	await db
		.prepare(
			`INSERT INTO market_daily_scans
			 (id, mode, provider, exchange, session_date, status, available_at, lease_token)
			 VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?)`
		)
		.bind(secondJob, '2026-05-13', now + 10, leaseToken)
		.run();
	await store.savePage({
		...master,
		jobId: secondJob,
		sessionDate: '2026-05-13',
		observedAt: '2026-05-13T09:00:00.000Z',
		items: [{ code: instrument.symbol, instrument }],
		nextCursor: null
	});

	assert.equal(
		await db
			.prepare('SELECT count(*) AS count FROM market_jquants_master_entry_refs')
			.first('count'),
		2
	);
	assert.equal(
		await db
			.prepare(
				'SELECT count(*) AS count FROM market_jquants_instrument_catalog WHERE instrument_json = ?'
			)
			.bind(JSON.stringify(instrument))
			.first('count'),
		1
	);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_jquants_master_entries').first('count'),
		2
	);
});

test('repairs a legacy checkpoint from its immutable artifact when resuming the scan', async () => {
	const part = await store.savePage({
		...master,
		items: [{ code: instrument.symbol, instrument }],
		nextCursor: null
	});
	await db.batch([
		db.prepare('DELETE FROM market_jquants_master_entry_refs'),
		db.prepare('UPDATE market_jquants_pages SET symbols_indexed = 0')
	]);
	const [first, duplicate] = await Promise.all([store.getPage(master), store.getPage(master)]);
	assert.deepEqual(first, part);
	assert.deepEqual(duplicate, part);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_jquants_master_entries').first('count'),
		1
	);
	assert.equal(
		await db.prepare('SELECT symbols_indexed FROM market_jquants_pages').first('symbols_indexed'),
		1
	);
});

test('limits completed-job repair and leaves corrupt and active checkpoints unindexed', async () => {
	const masterPart = await store.savePage({
		...master,
		items: [{ code: instrument.symbol, instrument }],
		nextCursor: null
	});
	const pricePart = await store.savePage({
		...prices,
		items: [{ code: instrument.symbol, bar }],
		observedAt: later,
		skipped: 0,
		nextCursor: null
	});
	await db.batch([
		db.prepare('DELETE FROM market_jquants_master_entry_refs'),
		db.prepare('DELETE FROM market_jquants_price_entries'),
		db.prepare('UPDATE market_jquants_pages SET symbols_indexed = 0')
	]);
	assert.equal(await store.hasUnindexedCommittedPages(), false);
	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 0, failed: 0 });
	await db
		.prepare("UPDATE market_daily_scans SET status = 'complete', lease_token = NULL WHERE id = ?")
		.bind(scope.jobId)
		.run();
	assert.equal(await store.hasUnindexedCommittedPages(), true);
	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 1, failed: 0 });
	await bucket.put(pricePart.key, 'corrupted');
	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 0, failed: 1 });
	assert.deepEqual(
		(
			await db
				.prepare('SELECT phase, symbols_indexed FROM market_jquants_pages ORDER BY phase')
				.all()
		).results,
		[
			{ phase: 'master', symbols_indexed: 1 },
			{ phase: 'prices', symbols_indexed: 0 }
		]
	);
	assert.deepEqual(await store.getPage(master), masterPart);
});

test('completed-job repair makes progress past a newer corrupt page', async () => {
	const rows = [{ code: instrument.symbol, instrument }];
	await store.savePage({ ...master, items: rows, nextCursor: null });
	await store.savePage({ ...prices, items: [], skipped: 0, nextCursor: null });

	const newerDate = '2026-05-13';
	const newerJob = 'jp-newer-run';
	const newer = {
		jobId: newerJob,
		sessionDate: newerDate,
		observedAt: `${newerDate}T09:00:00.000Z`
	};
	now = Date.parse(`${newerDate}T10:00:00.000Z`);
	await db
		.prepare(
			`INSERT INTO market_daily_scans
			 (id, mode, provider, exchange, session_date, status, available_at, lease_token)
			 VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?)`
		)
		.bind(newerJob, newerDate, now + 10, leaseToken)
		.run();
	const corrupt = await store.savePage({ ...master, ...newer, items: rows, nextCursor: null });
	await store.savePage({ ...prices, ...newer, items: [], skipped: 0, nextCursor: null });

	await db.batch([
		db.prepare('DELETE FROM market_jquants_master_entry_refs'),
		db.prepare("UPDATE market_jquants_pages SET symbols_indexed = 0 WHERE phase = 'master'"),
		db
			.prepare(
				"UPDATE market_daily_scans SET status = 'complete', lease_token = NULL WHERE id IN (?, ?)"
			)
			.bind(scope.jobId, newerJob)
	]);
	await bucket.put(corrupt.key, 'corrupted');

	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 0, failed: 1 });
	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 1, failed: 0 });
	assert.equal(await store.hasUnindexedCommittedPages(), true);
	assert.deepEqual(await store.reindexCommittedPages(1), { indexed: 0, failed: 1 });
});

test('requires ordered stages and rejects cursor forks and historic cycles', async () => {
	const start = { ...master, items: [], nextCursor: 'next+/=' };
	const end = { ...master, cursor: 'next+/=', items: [], nextCursor: null };
	const pricePage = { ...prices, items: [], skipped: 0, nextCursor: null };
	await assert.rejects(store.savePage(pricePage), /sequence/i);
	await assert.rejects(store.savePage(end), /sequence/i);
	const first = await store.savePage(start);
	assert.equal(first.rowCount, 0);
	assert.equal(first.nextCursor, 'next+/=');
	await assert.rejects(store.savePage(pricePage), /sequence/i);
	await assert.rejects(store.savePage({ ...end, cursor: 'wrong' }), /sequence/i);
	await assert.rejects(store.savePage({ ...end, nextCursor: end.cursor }), /cursor/i);
	const second = await store.savePage({ ...end, nextCursor: 'third', observedAt: later });
	await assert.rejects(
		store.savePage({ ...end, cursor: 'third', nextCursor: 'next+/=', observedAt: later }),
		/sequence/i
	);
	await assert.rejects(store.savePage({ ...end, cursor: 'third' }), /sequence/i);
	const third = await store.savePage({ ...end, cursor: 'third', observedAt: later });
	assert.deepEqual(await store.listParts(scope, 'master'), [first, second, third]);
	await assert.rejects(
		store.savePage({ ...end, cursor: 'after-terminal', observedAt: later }),
		/sequence/i
	);
	await assert.rejects(store.savePage(pricePage), /sequence/i);
	assert.equal((await store.savePage({ ...pricePage, observedAt: later })).ordinal, 1);
});

test('serializes concurrent writes to one immutable page and recovers it after lease expiry', async () => {
	const input = { ...master, items: [], nextCursor: 'more' };
	const [first, duplicate] = await Promise.all([store.savePage(input), store.savePage(input)]);
	assert.deepEqual(first, duplicate);
	await assert.rejects(store.savePage({ ...input, nextCursor: null }), /conflict/i);
	assert.deepEqual(
		(await bucket.list()).objects.map(({ key }) => key),
		[first.key]
	);
	now += 10;
	assert.deepEqual(await store.getPage(master), first);
	assert.deepEqual(await store.savePage(input), first);
	await assert.rejects(
		store.savePage({ ...input, cursor: 'more', nextCursor: null }),
		/lease|sequence/i
	);
	await assert.rejects(store.savePage({ ...input, jobId: 'jp-fixture' }), /lease|sequence/i);
	await assert.rejects(store.savePage({ ...input, sessionDate: '2026-05-13' }), /lease|sequence/i);
});

test('keeps a storage failure retryable without a premature checkpoint', async () => {
	const unavailable = new MarketJQuantsPageStore(
		db,
		{
			get: (key) => bucket.get(key),
			async put() {
				throw new Error('storage unavailable');
			}
		},
		{ now: () => now }
	);
	const input = { ...master, items: [], nextCursor: null };
	await assert.rejects(unavailable.savePage(input), /storage unavailable/i);
	assert.equal(await store.getPage(master), null);
	assert.deepEqual(
		await store.getPage(master),
		await store.getPage({ ...master, jobId: 'jp-fixture' })
	);
	const saved = await store.savePage(input);
	assert.deepEqual(await store.getPage(master), saved);
});

test('rechecks the lease after staging and lets a replacement worker commit the page', async () => {
	const expired = new MarketJQuantsPageStore(
		db,
		{
			get: (key) => bucket.get(key),
			async put(key, bytes, options) {
				await bucket.put(key, bytes, options);
				now += 10;
			}
		},
		{ now: () => now }
	);
	const input = { ...master, items: [], nextCursor: null };
	await assert.rejects(expired.savePage(input), /lease/i);
	assert.equal(await store.getPage(master), null);
	await db
		.prepare('UPDATE market_daily_scans SET lease_token = ?, available_at = ? WHERE id = ?')
		.bind('replacement-lease', now + 10, scope.jobId)
		.run();
	const saved = await store.savePage({ ...input, leaseToken: 'replacement-lease' });
	assert.deepEqual(await store.getPage(master), saved);
	assert.deepEqual(
		(await bucket.list()).objects.map(({ key }) => key),
		[saved.key]
	);
});
