import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { sha256 } from '../../apps/web/src/lib/server/v03/artifacts.ts';

const session = '2026-12-07';
const at = (time: string) => `${session}T${time}:00.000Z`;
const windows = [{ session, notBefore: at('08:00') }];
const stock: Instrument = {
	id: 'jquants:72030',
	provider: 'jquants',
	symbol: '72030',
	name: 'Synthetic listing',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};

function bar(revision: string, availableAt: string, close: number): Bar {
	return {
		session,
		open: 100,
		high: 150,
		low: 90,
		close,
		volume: 1000000,
		volumeBasis: 'raw',
		basis: 'raw',
		adjustment: { kind: 'none', factor: 1 },
		adjustedClose: null,
		revision,
		availableAt
	};
}

test('strict history gates native observations before ranking, including after month compaction', async (t) => {
	assert.equal(typeof MarketImportStore.prototype.historicalHistoryAt, 'function');
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {};',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const { DB: db, HISTORY: bucket } = await runtime.getBindings<{
		DB: D1Database;
		HISTORY: R2Bucket;
	}>();
	const migrations = new URL('../../migrations/', import.meta.url);
	for (const name of [
		'010_market_import.sql',
		'012_market_watchlist.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'041_market_capture_witnesses.sql'
	]) {
		const sql = await readFile(new URL(name, migrations), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	const store = new MarketImportStore(db, bucket);
	const save = async (candle: Bar, observedAt: string, instrument = stock) =>
		store.save({ instrument, bars: [candle], from: session, to: session, requests: 0, observedAt });
	const first = bar('initial', at('08:01'), 104);
	const scheduled = bar('scheduled', at('08:05'), 111);
	const correction = bar('revised', at('08:25'), 123);
	const oldImport = await save(first, at('08:02'));
	assert.deepEqual((await store.historyAt(stock.id, windows, at('08:03')))?.bars, [
		{ ...first, availableAt: at('08:02') }
	]);
	assert.equal(await store.historicalHistoryAt(stock.id, windows, at('08:03')), null);

	const replay = await save(first, at('08:04'));
	assert.equal(replay.stored, 0, 'the witnessed re-observation points to the original artifact');
	await db
		.prepare('INSERT INTO market_import_capture_witnesses (import_id, witnessed_at) VALUES (?, ?)')
		.bind(replay.id, at('08:06'))
		.run();
	assert.equal((await store.getImport(oldImport.id))?.id, oldImport.id);
	assert.equal(await store.historicalHistoryAt(stock.id, windows, at('08:05')), null);
	assert.deepEqual((await store.historicalHistoryAt(stock.id, windows, at('08:06')))?.bars, [
		{ ...first, availableAt: at('08:06') }
	]);

	let now = Date.parse(at('08:05'));
	const scans = new MarketDailyScanStore(db, { now: () => now, leaseMs: 60 * 60_000 });
	const pages = new MarketJQuantsPageStore(db, bucket, { now: () => now });
	const job = await scans.ensure({ provider: 'jquants', exchange: 'JP', sessionDate: session });
	const lease = await scans.claim(job.id);
	assert.ok(lease);
	const scope = {
		jobId: job.id,
		sessionDate: session,
		leaseToken: lease.leaseToken,
		cursor: null,
		nextCursor: null,
		observedAt: at('08:05')
	} as const;
	const master = await scans.next(job.id, lease.leaseToken);
	assert.equal(master?.symbol, '@master');
	const masterPart = await pages.savePage({
		...scope,
		phase: 'master',
		items: [{ code: stock.symbol, instrument: stock }]
	});
	await scans.checkpoint(job.id, lease.leaseToken, master, null);
	const prices = await scans.next(job.id, lease.leaseToken);
	assert.equal(prices?.symbol, '@prices');
	const pricesPart = await pages.savePage({
		...scope,
		phase: 'prices',
		skipped: 0,
		items: [{ code: stock.symbol, bar: scheduled }]
	});
	now = Date.parse(at('08:10'));
	assert.equal(
		(await scans.checkpoint(job.id, lease.leaseToken, prices, null))?.status,
		'complete'
	);
	const pagesJson = JSON.stringify(
		[masterPart, pricesPart].map(
			({ phase, ordinal, cursor, nextCursor, observedAt, rowCount, skipped, key, hash }) => ({
				phase,
				ordinal,
				cursor,
				nextCursor,
				observedAt,
				rowCount,
				skippedCount: skipped,
				artifactKey: key,
				artifactHash: hash
			})
		)
	);
	const hash = await sha256(new TextEncoder().encode(pagesJson));
	await db
		.prepare(
			'INSERT INTO market_jquants_capture_witnesses (job_id, witnessed_at, pages_sha256, pages_json) VALUES (?, ?, ?, ?)'
		)
		.bind(job.id, at('08:20'), hash, pagesJson)
		.run();

	const revised = await save(correction, at('08:27'));
	await db
		.prepare('INSERT INTO market_import_capture_witnesses (import_id, witnessed_at) VALUES (?, ?)')
		.bind(revised.id, at('09:30'))
		.run();
	assert.deepEqual((await store.historyAt(stock.id, windows, at('08:27')))?.bars, [
		{ ...correction, availableAt: at('08:27') }
	]);
	assert.deepEqual((await store.historicalHistoryAt(stock.id, windows, at('08:19')))?.bars, [
		{ ...first, availableAt: at('08:06') }
	]);
	const selected = await store.historicalHistoryAt(stock.id, windows, at('09:29'));
	const selectedAfter = await store.historicalHistoryAt(stock.id, windows, at('09:30'));
	assert.deepEqual(selected?.bars, [{ ...scheduled, availableAt: at('08:20') }]);
	assert.deepEqual(selectedAfter?.bars, [{ ...correction, availableAt: at('09:30') }]);
	assert.equal(selected?.lastObservedAt, at('08:20'));
	assert.deepEqual(
		(
			await store.historicalHistoryAt(
				stock.id,
				[{ ...windows[0], notAfter: at('08:19') }],
				at('09:30')
			)
		)?.bars,
		[{ ...first, availableAt: at('08:06') }]
	);
	assert.equal(
		await store.historicalHistoryAt(
			stock.id,
			[{ session, notBefore: `${session}T08:25:00.000001Z` }],
			at('09:30')
		),
		null
	);
	assert.deepEqual(
		await store.historicalHistoryAt(stock.id, windows, `${session}T09:30:00+00:00`),
		selectedAfter
	);
	await assert.rejects(
		store.historicalHistoryAt(stock.id, windows, `${session}T09:30:00+09:00`),
		RangeError
	);

	assert.equal((await store.compactMonth(stock.id, '2026-12')).status, 'compacted');
	assert.deepEqual(await store.historicalHistoryAt(stock.id, windows, at('09:29')), selected);
	assert.deepEqual(await store.historicalHistoryAt(stock.id, windows, at('09:30')), selectedAfter);

	const decisionDate = '2026-12-08';
	const decisionCutoff = `${decisionDate}T09:00:00.000Z`;
	const decision = await store.save({
		instrument: stock,
		bars: [{ ...correction, session: decisionDate, availableAt: decisionCutoff }],
		from: decisionDate,
		to: decisionDate,
		observedAt: decisionCutoff,
		requests: 0
	});
	await db
		.prepare('INSERT INTO market_import_capture_witnesses (import_id, witnessed_at) VALUES (?, ?)')
		.bind(decision.id, decisionCutoff)
		.run();
	const replayWindows = [
		{ ...windows[0], notAfter: at('09:29') },
		{ session: decisionDate, notBefore: `${decisionDate}T08:00:00.000Z` }
	];
	const strictBeforeRestore = await store.historicalHistoryAt(
		stock.id,
		replayWindows,
		decisionCutoff
	);
	assert.deepEqual(
		strictBeforeRestore?.bars.map(({ revision }) => revision),
		['scheduled', 'revised']
	);
	const restore = db.prepare(
		"UPDATE market_jquants_pages SET observed_at = ? WHERE job_id = ? AND phase = 'prices'"
	);
	await restore.bind(at('08:07'), job.id).run();
	assert.equal((await store.historyAt(stock.id, replayWindows, decisionCutoff))?.bars.length, 2);
	await assert.rejects(
		store.historicalHistoryAt(stock.id, replayWindows, decisionCutoff),
		/capture witness/i
	);
	await restore.bind(pricesPart.observedAt, job.id).run();
	const restoreMaster = db.prepare(
		"UPDATE market_jquants_pages SET row_count = ? WHERE job_id = ? AND phase = 'master'"
	);
	await restoreMaster.bind(masterPart.rowCount + 1, job.id).run();
	await assert.rejects(
		store.historicalHistoryAt(stock.id, replayWindows, decisionCutoff),
		/capture witness/i
	);
	await restoreMaster.bind(masterPart.rowCount, job.id).run();
	const changeDigest = db.prepare(
		'UPDATE market_jquants_capture_witnesses SET pages_sha256 = ? WHERE job_id = ?'
	);
	await changeDigest.bind('0'.repeat(64), job.id).run();
	await assert.rejects(
		store.historicalHistoryAt(stock.id, replayWindows, decisionCutoff),
		/capture witness/i
	);
	await changeDigest.bind(hash, job.id).run();
	assert.deepEqual(
		await store.historicalHistoryAt(stock.id, replayWindows, decisionCutoff),
		strictBeforeRestore
	);

	const topix: Instrument = { ...stock, id: 'jquants:TOPIX', symbol: 'TOPIX', asset: 'index' };
	const wrongMarket: Instrument = { ...stock, id: 'jquants:99840', symbol: '99840', market: 'US' };
	for (const instrument of [topix, wrongMarket]) {
		const imported = await save({ ...first, volume: null }, at('08:03'), instrument);
		await db
			.prepare(
				'INSERT INTO market_import_capture_witnesses (import_id, witnessed_at) VALUES (?, ?)'
			)
			.bind(imported.id, at('08:04'))
			.run();
	}
	assert.deepEqual(
		(await store.historicalHistoryAt(topix.id, windows, at('08:04')))?.instrument,
		topix
	);
	assert.ok(await store.historyAt(wrongMarket.id, windows, at('08:04')));
	assert.equal(await store.historicalHistoryAt(wrongMarket.id, windows, at('08:04')), null);
});
