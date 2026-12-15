import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketCaptureWitnesses } from '../../apps/web/src/lib/server/market-capture-witnesses.ts';
import worker from '../../apps/web/src/market-scan-worker.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
const observedAt = '2026-12-04T07:00:00.123Z';
const completedAt = '2026-12-04T07:00:05.456Z';
const later = '2026-12-05T07:00:01.789Z';
const recovered = '2026-12-05T07:01:01.789Z';
const session = '2026-12-04';

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const file of [
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'041_market_capture_witnesses.sql',
		'059_market_jquants_backfill.sql',
		'061_market_daily_recovery.sql',
		'068_exchange_calendar_years.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.trim()
				.split(/\n\s*\n/)
				.flatMap((group) =>
					group.startsWith('CREATE TRIGGER')
						? [db.prepare(group)]
						: group
								.split(';')
								.filter((part) => part.trim())
								.map((part) => db.prepare(part))
				)
		);
	}
});

after(async () => runtime.dispose());

async function scan(
	id: string,
	{ indexed = 1, status = 'complete', broken = false, sessionDate = session } = {}
) {
	await db
		.prepare(
			`INSERT INTO market_daily_scans (id,mode,provider,exchange,session_date,status,available_at)
		VALUES (?, 'live', 'jquants', 'JP', ?, ?, ?)`
		)
		.bind(id, sessionDate, status, Date.parse(completedAt))
		.run();
	const pages = [
		['master', 1, null, 'next"頁', 'a'],
		['master', 2, broken ? 'different' : 'next"頁', null, 'b'],
		['prices', 1, null, null, 'c']
	] as const;
	const expected = pages.map(([phase, ordinal, cursor, nextCursor, byte]) => ({
		phase,
		ordinal,
		cursor,
		nextCursor,
		observedAt,
		rowCount: 2,
		skippedCount: 1,
		artifactKey: `market-data/jquants/v1/${id}/${sessionDate}/${phase}/${byte.repeat(64)}.json`,
		artifactHash: byte.repeat(64)
	}));
	for (const page of [...expected].reverse()) {
		await db
			.prepare(`INSERT INTO market_jquants_pages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
			.bind(
				id,
				sessionDate,
				page.phase,
				page.ordinal,
				page.cursor,
				page.nextCursor,
				page.rowCount,
				page.skippedCount,
				page.observedAt,
				page.artifactKey,
				page.artifactHash,
				indexed
			)
			.run();
	}
	return expected;
}

async function storeImport(id: string, provider: 'jquants' | 'eodhd', market: 'JP' | 'US') {
	const instrumentId = `${provider}:${id}`;
	const instrument = JSON.stringify({ id: instrumentId, provider, market });
	await db.batch([
		db
			.prepare('INSERT INTO market_instruments VALUES (?, ?, ?, ?, ?, ?)')
			.bind(instrumentId, provider, market, id, instrument, observedAt),
		db
			.prepare(
				`INSERT INTO market_import_jobs
			(id,instrument_id,instrument_json,from_session,to_session,request_count,observed_at,received)
			VALUES (?, ?, ?, ?, ?, 1, ?, 0)`
			)
			.bind(id, instrumentId, instrument, session, session, observedAt)
	]);
}

test('only an exact complete ordered indexed JP scan attests; repairs and replays preserve the first stamp', async () => {
	const pages = await scan('repaired', { indexed: 0 });
	await scan('partial', { status: 'partial', sessionDate: '2026-12-03' });
	await scan('broken', { broken: true, sessionDate: '2026-12-02' });
	let now = Date.parse(observedAt);
	const store = new MarketCaptureWitnesses(db, () => now);
	for (const id of ['missing', 'partial', 'broken', 'repaired'])
		assert.equal(await store.attestScan(id), false);
	await db
		.prepare("UPDATE market_jquants_pages SET symbols_indexed=1 WHERE job_id='repaired'")
		.run();
	assert.equal(await store.attestScan('repaired'), true);
	now = Date.parse(later);
	assert.equal(await store.attestScan('repaired'), false);
	const row = await db
		.prepare("SELECT * FROM market_jquants_capture_witnesses WHERE job_id='repaired'")
		.first();
	const json = JSON.stringify(pages);
	assert.deepEqual(row, {
		job_id: 'repaired',
		witnessed_at: completedAt,
		pages_json: json,
		pages_sha256: createHash('sha256').update(json).digest('hex')
	});
});

test('failed witness transactions recover at their later clock and leave manual imports committed', async () => {
	await storeImport('manual-jp', 'jquants', 'JP');
	await storeImport('manual-us', 'eodhd', 'US');
	await scan('recovery', { sessionDate: '2026-12-01' });
	await db
		.prepare(
			`CREATE TRIGGER fail_scan_witness BEFORE INSERT ON market_jquants_capture_witnesses
		WHEN NEW.job_id = 'recovery' BEGIN SELECT RAISE(ABORT, 'test transient write'); END`
		)
		.run();
	await db
		.prepare(
			`CREATE TRIGGER fail_import_witness BEFORE INSERT ON market_import_capture_witnesses
		WHEN NEW.import_id = 'manual-jp' BEGIN SELECT RAISE(ABORT, 'test transient write'); END`
		)
		.run();
	let now = Date.parse(later);
	const store = new MarketCaptureWitnesses(db, () => now);
	await assert.rejects(store.attestScan('recovery'), /test transient write/);
	await assert.rejects(store.attestImport('manual-jp'), /test transient write/);
	assert.equal(
		await db.prepare("SELECT status FROM market_daily_scans WHERE id='recovery'").first('status'),
		'complete'
	);
	assert.equal(
		await db.prepare("SELECT id FROM market_import_jobs WHERE id='manual-jp'").first('id'),
		'manual-jp'
	);
	await db.batch([
		db.prepare('DROP TRIGGER fail_scan_witness'),
		db.prepare('DROP TRIGGER fail_import_witness')
	]);
	now = Date.parse(recovered);
	assert.equal(await store.reconcileScans(), 1);
	assert.equal(await store.reconcileImports(), 1);
	assert.equal(await store.attestImport('manual-jp'), false);
	assert.equal(await store.attestImport('manual-us'), false);
	assert.equal(
		await db
			.prepare("SELECT witnessed_at FROM market_jquants_capture_witnesses WHERE job_id='recovery'")
			.first('witnessed_at'),
		recovered
	);
	assert.deepEqual(
		(await db.prepare('SELECT * FROM market_import_capture_witnesses').all()).results,
		[{ import_id: 'manual-jp', witnessed_at: recovered }]
	);
});

test('a complete JP queue redelivery records the witness without credentials or provider work', async () => {
	const jobId = '12345678-1234-1234-1234-123456789012';
	await scan(jobId, { sessionDate: '2026-11-30' });
	let acked = 0;
	let retried = 0;
	const batch = {
		queue: 'trendivis-daily-scans-local',
		messages: [{ body: { jobId }, ack: () => acked++, retry: () => retried++ }]
	} as unknown as Parameters<typeof worker.queue>[0];
	const env = { DB: db, MARKET_SCAN_MODE: 'jquants' } as Parameters<typeof worker.queue>[1];
	await worker.queue(batch, env);
	assert.equal(acked, 1);
	assert.equal(retried, 0);
	const witnessedAt = await db
		.prepare('SELECT witnessed_at FROM market_jquants_capture_witnesses WHERE job_id=?')
		.bind(jobId)
		.first<string>('witnessed_at');
	assert.ok(witnessedAt && witnessedAt >= completedAt);
});

test('a manual witness is no earlier than any committed bar observation', async () => {
	const id = 'future-manual';
	await storeImport(id, 'jquants', 'JP');
	const instrumentId = `jquants:${id}`;
	await db.batch([
		db.prepare('UPDATE market_import_jobs SET received=1 WHERE id=?').bind(id),
		db
			.prepare('INSERT INTO market_bar_revisions VALUES (?, ?, ?, ?, 0, ?)')
			.bind(instrumentId, session, 'revision', id, recovered),
		db
			.prepare(
				`INSERT INTO market_bar_observations
			SELECT instrument_id, ?, ?, job_order, 0, ? FROM market_import_jobs WHERE id=?`
			)
			.bind(session, 'revision', recovered, id)
	]);
	const store = new MarketCaptureWitnesses(db, () => Date.parse(later));
	assert.equal(await store.attestImport(id), true);
	assert.equal(
		await db
			.prepare('SELECT witnessed_at FROM market_import_capture_witnesses WHERE import_id = ?')
			.bind(id)
			.first('witnessed_at'),
		recovered
	);
});
