import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { HistoricalJpReplay } from '../../apps/web/src/lib/server/historical-jp-replay.ts';
import { MarketCaptureWitnesses } from '../../apps/web/src/lib/server/market-capture-witnesses.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { sha256 } from '../../apps/web/src/lib/server/v03/artifacts.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const session = '2026-12-01';
const cutoff = '2026-12-01T08:10:00.000Z';
const observed = '2026-12-01T08:04:00.000Z';
const witnessed = '2026-12-01T08:05:00.000Z';
const now = Date.parse('2026-12-04T11:00:00.000Z');
let db: D1Database;
let bucket: R2Bucket;
let replay: HistoricalJpReplay;
let imports: MarketImportStore;

function instrument(symbol: string, name = symbol): Instrument {
	return {
		id: `jquants:${symbol}`,
		provider: 'jquants',
		symbol,
		name,
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: symbol === 'TOPIX' ? 'index' : 'stock'
	};
}

async function seedArchive({
	date,
	id,
	at,
	attest
}: {
	date: string;
	id: string;
	at: string;
	attest: string | null;
}) {
	const masters = [
		['000A0', instrument('000A0', 'Archived master name')],
		['000B0', instrument('000B0')],
		['000C0', null]
	] as const;
	const pages = (['master', 'prices'] as const).map((phase, index) => ({
		phase,
		ordinal: 1,
		cursor: null,
		nextCursor: null,
		observedAt: at,
		rowCount: index === 0 ? masters.length : 1,
		skippedCount: 0,
		artifactKey: `synthetic/${id}/${phase}`,
		artifactHash: String(index + 1).repeat(64)
	}));
	const pagesJson = JSON.stringify(pages);
	const statements = [
		db
			.prepare(
				`INSERT INTO market_daily_scans
			(id, mode, provider, exchange, session_date, status, available_at)
			VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?)`
			)
			.bind(id, date, Date.parse(at)),
		...pages.map((page) =>
			db
				.prepare(
					`INSERT INTO market_jquants_pages (job_id, session_date, phase, ordinal, input_cursor, next_cursor,
				row_count, skipped_count, observed_at, artifact_key, artifact_sha256, symbols_indexed)
				VALUES (?, ?, ?, 1, NULL, NULL, ?, 0, ?, ?, ?, 1)`
				)
				.bind(id, date, page.phase, page.rowCount, at, page.artifactKey, page.artifactHash)
		),
		...masters.map(([code, meta]) =>
			db
				.prepare(
					`INSERT INTO market_jquants_master_entries_legacy (job_id, phase, ordinal, code, instrument_json)
				VALUES (?, 'master', 1, ?, ?)`
				)
				.bind(id, code, meta ? JSON.stringify(meta) : null)
		),
		db
			.prepare(
				`INSERT INTO market_jquants_price_entries (job_id, phase, ordinal, code, revision, item_offset)
			VALUES (?, 'prices', 1, '000A0', 'archive-marker', 0)`
			)
			.bind(id)
	];
	if (attest)
		statements.push(
			db
				.prepare(
					`INSERT INTO market_jquants_capture_witnesses
		(job_id,witnessed_at,pages_sha256,pages_json) VALUES (?, ?, ?, ?)`
				)
				.bind(id, attest, await sha256(new TextEncoder().encode(pagesJson)), pagesJson)
		);
	await db.batch(statements);
}

function barsFor(symbol: string) {
	const calendar = exchangeSessions('JP', exchangeCalendarCoverage('JP').from, session);
	assert.ok(calendar);
	return calendar.slice(-301).map(({ date, closesAt }, index): Bar => {
		const close = 100 + index;
		return {
			session: date,
			open: close - 1,
			high: close + 1,
			low: close - 2,
			close,
			volume: symbol === 'TOPIX' ? null : 10000,
			basis: 'raw',
			volumeBasis: 'raw',
			adjustedClose: null,
			adjustment: { factor: 1, kind: 'none' },
			availableAt:
				date === session ? observed : new Date(Date.parse(closesAt) + 90 * 60_000).toISOString(),
			revision: `revision:${symbol}:${date}`
		};
	});
}

async function saveSeries(symbol: string, attestedAt: string, id: string, correction = false) {
	const bars = barsFor(symbol);
	if (correction) {
		const last = bars.at(-1)!;
		bars.splice(0, bars.length, {
			...last,
			close: last.close + 0.5,
			revision: 'newer-correction',
			availableAt: attestedAt
		});
	}
	await imports.save(
		{
			instrument: instrument(symbol, 'Current metadata is not evidence of membership'),
			bars,
			from: bars[0].session,
			to: session,
			requests: 1,
			observedAt: correction ? attestedAt : observed
		},
		{ id }
	);
	await db
		.prepare(`INSERT INTO market_import_capture_witnesses (import_id, witnessed_at) VALUES (?, ?)`)
		.bind(id, attestedAt)
		.run();
}

before(async () => {
	({ DB: db, HISTORY: bucket } = await runtime.getBindings<{
		DB: D1Database;
		HISTORY: R2Bucket;
	}>());
	for (const name of [
		'010_market_import',
		'012_market_watchlist',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'080_market_jquants_compact_master',
		'041_market_capture_witnesses',
		'042_historical_jp_replay_frames'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	replay = new HistoricalJpReplay(db, bucket, () => now);
	imports = new MarketImportStore(db, bucket);
});

after(async () => {
	await runtime.dispose();
});

test('pins the witnessed master and one bounded price series at a time, with immutable revisions', async () => {
	await seedArchive({
		date: session,
		id: 'master-capture',
		at: '2026-12-01T08:01:00.000Z',
		attest: witnessed
	});
	await saveSeries('000A0', witnessed, 'stock-observations');
	await saveSeries('TOPIX', witnessed, 'topix-observations');
	const requested = { session, asOf: cutoff, codes: ['99990', '000C0', '000B0', '000A0', '000A0'] };
	const [frame, repeat] = await Promise.all([
		replay.create(requested),
		replay.create({
			...requested,
			asOf: '2026-12-01T08:10:00+00:00',
			codes: ['000A0', '000B0', '000C0', '99990']
		})
	]);
	assert.deepEqual(repeat, frame);
	assert.equal(frame.status, 'pending');
	assert.equal(frame.sourceJobId, 'master-capture');
	assert.equal(frame.witnessedAt, witnessed);
	assert.equal(frame.items[0].instrument?.name, 'Archived master name');
	assert.deepEqual(
		frame.items.map(({ code, reason }) => [code, reason]),
		[
			['000A0', null],
			['000B0', 'no_indexed_price'],
			['000C0', 'unsupported_instrument'],
			['99990', 'not_in_master']
		]
	);
	assert.equal(frame.total, 5);
	assert.equal(frame.processed, 3);
	assert.equal(await replay.input(frame.id), null);

	let entered = () => {};
	let resume = () => {};
	const claimed = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const paused = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const pausedBucket = new Proxy(bucket, {
		get(target, key) {
			if (key === 'get') {
				return async (objectKey: string) => {
					if (objectKey.includes('/historical-jp-replay/plans/')) {
						entered();
						await paused;
					}
					return target.get(objectKey);
				};
			}
			const prop = Reflect.get(target, key);
			return typeof prop === 'function' ? prop.bind(target) : prop;
		}
	});
	const benchmarkWork = new HistoricalJpReplay(db, pausedBucket, () => now).advance(frame.id);
	await claimed;
	try {
		assert.deepEqual(
			await replay.advance(frame.id),
			frame,
			'a concurrent advance cannot pass the benchmark lease'
		);
	} finally {
		resume();
	}
	const next = await benchmarkWork;
	assert.equal(next?.status, 'pending');
	assert.equal(next.benchmark.status, 'ready');
	assert.equal(next.processed, 4);
	await saveSeries('000A0', '2026-12-01T08:11:00.000Z', 'later-stock-correction', true);
	const ready = await replay.advance(frame.id);
	assert.equal(ready?.status, 'ready');
	assert.equal(ready.processed, 5);
	const input = await replay.input(frame.id);
	assert.ok(input);
	assert.equal(input.as_of, cutoff);
	assert.equal(input.calendar.length, 301);
	assert.equal(input.calendar.at(-1)?.date, session);
	assert.equal(input.benchmark_bars?.length, 301);
	assert.equal(input.instruments.length, 1);
	assert.equal(input.instruments[0].bars.length, 301);
	assert.match(input.instruments[0].bars.at(-1)?.revision ?? '', /revision:000A0:/);
	assert.equal(input.instruments[0].bars.at(-1)?.available_at, witnessed);
	assert.deepEqual(await replay.advance(frame.id), ready);
	assert.deepEqual(await replay.create(requested), ready);
	assert.deepEqual(await replay.input(frame.id), input);
	assert.ok((await replay.list()).some(({ id }) => id === frame.id));
});

test('fails closed on unstamped or too-late capture, invalid decision windows and no eligible stock', async () => {
	await seedArchive({
		date: '2026-12-02',
		id: 'old-unwitnessed',
		at: '2026-12-02T08:01:00.000Z',
		attest: null
	});
	await seedArchive({
		date: '2026-12-03',
		id: 'late-witness',
		at: '2026-12-03T08:01:00.000Z',
		attest: '2026-12-03T08:11:00.000Z'
	});
	await assert.rejects(
		replay.create({ session: '2026-12-02', asOf: '2026-12-02T08:10:00.000Z', codes: ['000A0'] }),
		{ code: 'historical_capture_unavailable' }
	);
	await assert.rejects(
		replay.create({ session: '2026-12-03', asOf: '2026-12-03T08:10:00.000Z', codes: ['000A0'] }),
		{ code: 'historical_capture_unavailable' }
	);
	for (const input of [
		{ session, asOf: '2026-12-01T07:59:59.999Z', codes: ['000A0'] },
		{ session, asOf: '2026-12-02T00:00:00.000Z', codes: ['000A0'] },
		{ session, asOf: cutoff, codes: ['000a0'] },
		{ session, asOf: cutoff, codes: ['000A0', '000B0', '000C0', '000D0', '000E0', '000F0'] }
	])
		await assert.rejects(replay.create(input), { code: 'invalid_historical_replay' });

	const unavailable = await replay.create({ session, asOf: witnessed, codes: ['000B0'] });
	assert.equal(unavailable.status, 'unavailable');
	assert.equal(unavailable.processed, unavailable.total);
	assert.equal(await replay.input(unavailable.id), null);
});

test('settles pending stocks when no benchmark history is witnessed by the cutoff', async () => {
	const date = '2026-11-27';
	const before = '2026-11-27T08:10:00.000Z';
	await seedArchive({
		date,
		id: 'missing-benchmark',
		at: '2026-11-27T08:01:00.000Z',
		attest: '2026-11-27T08:05:00.000Z'
	});
	const frame = await replay.create({ session: date, asOf: before, codes: ['000A0', '000B0'] });
	assert.equal(frame.status, 'pending');
	const blocked = await replay.advance(frame.id);
	assert.equal(blocked?.status, 'unavailable');
	assert.equal(blocked.processed, blocked.total);
	assert.deepEqual(blocked.benchmark, { status: 'excluded', reason: 'confirmed_history_short' });
	assert.deepEqual(
		blocked.items.map(({ reason }) => reason),
		['benchmark_unavailable', 'no_indexed_price']
	);
	assert.equal(await replay.input(frame.id), null);
});

test('rejects a changed archived page after the capture witness was recorded', async () => {
	const date = '2026-11-30';
	await seedArchive({
		date,
		id: 'changed-pages',
		at: '2026-11-30T08:01:00.000Z',
		attest: '2026-11-30T08:05:00.000Z'
	});
	await db
		.prepare(
			`UPDATE market_jquants_pages SET observed_at = '2026-11-30T08:02:00.000Z'
		WHERE job_id = 'changed-pages' AND phase = 'master'`
		)
		.run();
	await assert.rejects(
		replay.create({ session: date, asOf: '2026-11-30T08:10:00.000Z', codes: ['000A0'] }),
		{ code: 'historical_capture_unavailable' }
	);
});

test('resumes warmup beyond 20 separately witnessed scheduled R2 objects', async () => {
	const date = '2026-11-26';
	const code = '777A0';
	const localCutoff = `${date}T08:10:00.000Z`;
	const calendar = exchangeSessions('JP', exchangeCalendarCoverage('JP').from, date);
	assert.ok(calendar);
	const full = calendar.slice(-301);
	const bars = (symbol: string) =>
		full.map(({ date: day, closesAt }, index): Bar => {
			const close = 200 + index;
			return {
				session: day,
				availableAt: new Date(Date.parse(closesAt) + 91 * 60_000).toISOString(),
				revision: `bounded:${symbol}:${day}`,
				open: close - 1,
				high: close + 1,
				low: close - 2,
				close,
				basis: 'raw',
				volumeBasis: 'raw',
				volume: symbol === 'TOPIX' ? null : 10000,
				adjustedClose: null,
				adjustment: { factor: 1, kind: 'none' }
			};
		});
	async function witnessedImport(symbol: string, window: readonly Bar[]) {
		const last = window.at(-1)!;
		const capturedAt = new Date(Date.parse(last.availableAt) + 60_000).toISOString();
		await imports.save(
			{
				instrument: instrument(symbol),
				bars: [...window],
				from: window[0].session,
				to: last.session,
				observedAt: last.availableAt,
				requests: 1
			},
			{ id: `bounded:${symbol}` }
		);
		assert.equal(
			await new MarketCaptureWitnesses(db, () => Date.parse(capturedAt)).attestImport(
				`bounded:${symbol}`
			),
			true
		);
	}
	const stock = bars(code);
	await witnessedImport(code, stock.slice(0, -22));
	await witnessedImport('TOPIX', bars('TOPIX'));
	for (const bar of stock.slice(-22)) {
		const observationTime = Date.parse(bar.availableAt);
		const scans = new MarketDailyScanStore(db, { now: () => observationTime + 1000 });
		const pages = new MarketJQuantsPageStore(db, bucket, { now: () => observationTime + 1000 });
		const job = await scans.ensure({
			provider: 'jquants',
			exchange: 'JP',
			sessionDate: bar.session
		});
		const lease = await scans.claim(job.id);
		assert.ok(lease);
		const scope = {
			jobId: job.id,
			sessionDate: bar.session,
			observedAt: bar.availableAt,
			leaseToken: lease.leaseToken
		};
		const master = await scans.next(job.id, lease.leaseToken);
		assert.ok(master);
		await pages.savePage({
			...scope,
			phase: 'master',
			cursor: master.cursor,
			nextCursor: null,
			items: [{ code, instrument: instrument(code, 'Witnessed scheduled listing') }]
		});
		assert.equal(
			(await scans.checkpoint(job.id, lease.leaseToken, master, null))?.status,
			'active'
		);
		const prices = await scans.next(job.id, lease.leaseToken);
		assert.ok(prices);
		await pages.savePage({
			...scope,
			phase: 'prices',
			cursor: prices.cursor,
			nextCursor: null,
			items: [{ code, bar }],
			skipped: 0
		});
		assert.equal(
			(await scans.checkpoint(job.id, lease.leaseToken, prices, null))?.status,
			'complete'
		);
		assert.equal(
			await new MarketCaptureWitnesses(db, () => observationTime + 2000).attestScan(job.id),
			true
		);
	}

	const frame = await replay.create({ session: date, asOf: localCutoff, codes: [code] });
	assert.equal((await replay.advance(frame.id))?.benchmark.status, 'ready');
	const partial = await replay.advance(frame.id);
	assert.equal(partial?.status, 'pending', JSON.stringify(partial?.items));
	assert.equal(partial.items[0].historySessions, 20);
	assert.equal(await replay.input(frame.id), null);
	const resumed = new HistoricalJpReplay(db, bucket, () => now);
	const collected = await resumed.advance(frame.id);
	assert.equal(collected?.status, 'pending');
	assert.equal(collected.items[0].historySessions, 301);
	const key = await db
		.prepare(
			`SELECT artifact_key FROM historical_jp_replay_history_slices
			WHERE frame_id = ? AND position = 1 AND start_index = 0`
		)
		.bind(frame.id)
		.first<string>('artifact_key');
	assert.ok(key);
	const stored = await bucket.get(key);
	assert.ok(stored);
	const original = await stored.arrayBuffer();
	const damaged = new Blob(['{}']).stream().pipeThrough(new CompressionStream('gzip'));
	await bucket.put(key, await new Response(damaged).arrayBuffer());
	await assert.rejects(resumed.advance(frame.id), /corrupted/i);
	assert.deepEqual(await resumed.get(frame.id), collected);
	assert.equal(await resumed.input(frame.id), null);
	await bucket.put(key, original);
	assert.equal((await resumed.advance(frame.id))?.status, 'ready');
	const wire = await resumed.input(frame.id);
	assert.equal(wire?.instruments[0].bars.length, 301);
	assert.match(
		wire?.instruments[0].bars[279]?.revision ?? '',
		/^jquants-split-v1:1:bounded:777A0:/
	);
	assert.equal(wire?.instruments[0].bars.at(-1)?.available_at, `${date}T08:01:02.000Z`);
});
