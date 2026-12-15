import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { readStoredPriceAnalysis } from '../../apps/web/src/lib/server/insights/price-analysis.ts';
import { importedCompanyFor } from '../../apps/web/src/lib/server/insights/imported-company.ts';
import { importedInstrumentProfile } from '../../apps/web/src/lib/server/insights/imported-instrument-profile.ts';
import { prepareMarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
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
const other: Instrument = {
	...instrument,
	id: 'jquants:72030',
	symbol: '72030',
	name: 'Other Industries'
};
const session = '2026-12-07';
const open = `${session}T01:00:00.000Z`;
const observed = `${session}T08:05:00.000Z`;
const published = `${session}T08:10:00.000Z`;
const windows = [{ session, notBefore: `${session}T08:00:00.000Z` }];
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let scans: MarketDailyScanStore;
let pages: MarketJQuantsPageStore;
let history: MarketImportStore;
let now: number;

function bar(sessionDate: string, availableAt: string, revision = 'scheduled', close = 106): Bar {
	return {
		session: sessionDate,
		open: 100,
		high: 120,
		low: 98,
		close,
		volume: 12000,
		volumeBasis: 'raw',
		adjustedClose: null,
		adjustment: { kind: 'none', factor: 1 },
		basis: 'raw',
		revision,
		availableAt
	};
}

function supported(instrument: Instrument) {
	return { code: instrument.symbol, instrument };
}

function raw(code: string, bar: Bar) {
	return { code, bar };
}

async function claim(sessionDate: string, observedAt: string) {
	now = Date.parse(observedAt);
	const job = await scans.ensure({ provider: 'jquants', exchange: 'JP', sessionDate });
	const lease = await scans.claim(job.id);
	assert.ok(lease);
	return lease;
}

async function stage(
	candle: Bar,
	{
		masterPages = [[supported(instrument)]],
		priceRows = [raw(instrument.symbol, candle)]
	}: {
		masterPages?: { code: string; instrument: Instrument | null }[][];
		priceRows?: { code: string; bar: Bar }[];
	} = {}
) {
	const { session: sessionDate, availableAt: observedAt } = candle;
	const { job, leaseToken } = await claim(sessionDate, observedAt);
	const scope = { jobId: job.id, sessionDate, leaseToken, observedAt };
	for (const [index, items] of masterPages.entries()) {
		const step = await scans.next(job.id, leaseToken);
		assert.equal(step?.symbol, '@master');
		const nextCursor = index + 1 < masterPages.length ? `master-${index + 1}` : null;
		await pages.savePage({ ...scope, phase: 'master', cursor: step.cursor, nextCursor, items });
		assert.equal((await scans.checkpoint(job.id, leaseToken, step, nextCursor))?.status, 'active');
	}
	const step = await scans.next(job.id, leaseToken);
	assert.equal(step?.symbol, '@prices');
	const input = {
		...scope,
		phase: 'prices',
		cursor: step.cursor,
		nextCursor: null,
		items: priceRows,
		skipped: 0
	} as const;
	const part = await pages.savePage(input);
	return {
		part,
		replay: () => pages.savePage(input),
		async finish(at: string) {
			now = Date.parse(at);
			assert.equal((await scans.checkpoint(job.id, leaseToken, step, null))?.status, 'complete');
		},
		async fail() {
			assert.equal(
				(await scans.fail(job.id, leaseToken, step, 'transport_error', { retryable: false }))
					?.status,
				'partial'
			);
		}
	};
}

async function saveManual(candle: Bar, observedAt: string) {
	const { session: date } = candle;
	return history.save({
		instrument,
		bars: [candle],
		from: date,
		to: date,
		requests: 1,
		observedAt
	});
}

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const filename of [
		'010_market_import.sql',
		'012_market_watchlist.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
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
	scans = new MarketDailyScanStore(db, { now: () => now, leaseMs: 60 * 60_000 });
	pages = new MarketJQuantsPageStore(db, bucket, { now: () => now });
	history = new MarketImportStore(db, bucket);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_daily_scans'),
		db.prepare('DELETE FROM market_history_archives'),
		db.prepare('DELETE FROM market_bar_observations'),
		db.prepare('DELETE FROM market_bar_revisions'),
		db.prepare('DELETE FROM market_import_jobs'),
		db.prepare('DELETE FROM market_instruments')
	]);
	const objects = (await bucket.list()).objects.map(({ key }) => key);
	if (objects.length) await bucket.delete(objects);
});

after(() => runtime.dispose());

test('uses the shared detail identity and saved prices for a scan-only ETF outside the stock catalog', async () => {
	const etf = {
		...instrument,
		id: 'jquants:13050',
		symbol: '13050',
		name: 'TOPIX ETF fixture',
		asset: 'etf'
	} satisfies Instrument;
	const candle = bar(session, observed);
	const job = await stage(candle, {
		masterPages: [[supported(etf)]],
		priceRows: [raw(etf.symbol, candle)]
	});
	await job.finish(published);

	assert.equal(
		await db.prepare('SELECT 1 FROM market_instruments WHERE instrument_id=?').bind(etf.id).first(),
		null
	);
	assert.deepEqual(await importedCompanyFor(db, bucket as unknown as R2Bucket, etf.id), {
		id: etf.id,
		market: 'JP'
	});
	const profile = await importedInstrumentProfile(
		db,
		bucket as unknown as R2Bucket,
		'JP',
		etf.id,
		'ja'
	);
	assert.equal(profile?.asset, 'etf');
	assert.equal(profile?.snapshot.companies[0]?.close, candle.close);
	assert.equal(profile?.snapshot.companies[0]?.operatingProfit, null);
	const analysis = await readStoredPriceAnalysis({
		db,
		bucket: bucket as unknown as R2Bucket,
		market: 'JP',
		instrumentId: etf.id,
		session,
		period: '1m',
		range: { from: session, to: session }
	});
	assert.equal(analysis.latest?.close, candle.close);
});

test('reads a full month of stored closes and adjusts across its read boundaries', async () => {
	const from = '2026-07-01';
	const to = '2026-07-31';
	const split = '2026-07-21';
	const dates = exchangeSessions('JP', from, to)!.map(({ date }) => date);
	assert.ok(dates.length > 20);
	for (const date of dates) {
		const close = date < split ? 100 : 50;
		const captured = await stage({
			...bar(date, `${date}T08:05:00.000Z`, `revision-${date}`, close),
			open: close,
			high: close,
			low: close,
			adjustment: date === split ? { kind: 'split', factor: 0.5 } : { kind: 'none', factor: 1 }
		});
		await captured.finish(`${date}T08:10:00.000Z`);
	}
	const input = {
		db,
		bucket: bucket as unknown as R2Bucket,
		market: 'JP',
		instrumentId: instrument.id,
		session: to
	} as const;
	const monthly = await readStoredPriceAnalysis({ ...input, period: '1m', range: { from, to } });
	const prices = dates.map((date) => ({ session: date, close: 50 }));
	assert.equal(monthly.basis, 'split_adjusted');
	assert.equal(monthly.latest?.sma20, 50);
	assert.deepEqual(
		monthly.points.map(({ session, close }) => ({ session, close })),
		prices
	);
	const older = '2025-08-05';
	const earlier = await stage(bar(older, `${older}T08:05:00.000Z`, `revision-${older}`, 100));
	await earlier.finish(`${older}T08:10:00.000Z`);
	const annual = await readStoredPriceAnalysis({ ...input, period: '1y' });
	assert.equal(annual.basis, 'split_adjusted');
	assert.deepEqual(
		annual.points.map(({ session, close }) => ({ session, close })),
		[{ session: older, close: 50 }, ...prices]
	);
});

test('a completed dated scan exposes only matched symbols with actual prices', async () => {
	const candle = bar(session, observed);
	const scan = await stage(candle, {
		masterPages: [[supported(other), { code: '89730', instrument: null }], [supported(instrument)]],
		priceRows: [
			raw('89730', bar(session, observed, 'excluded', 102)),
			raw(instrument.symbol, candle),
			raw('99990', bar(session, observed, 'unknown', 111))
		]
	});

	assert.deepEqual(await history.listInstruments(), []);
	assert.equal(await history.history(instrument.id), null);
	await scan.finish(published);
	assert.deepEqual(await scan.replay(), scan.part);

	assert.deepEqual(await history.listInstruments(), [instrument]);
	assert.deepEqual(await history.getInstrument(instrument.id), instrument);
	for (const code of [other.symbol, '89730', '99990']) {
		assert.equal(await history.getInstrument(`jquants:${code}`), null);
	}
	assert.deepEqual(await history.listHistoryMonths(instrument.id), ['2026-12']);
	assert.deepEqual(await history.history(instrument.id), {
		instrument,
		bars: [{ ...candle, availableAt: published }],
		totalSessions: 1,
		limited: false,
		lastObservedAt: published
	});
	assert.equal(await history.historyAt(instrument.id, windows, observed), null);
	assert.deepEqual((await history.historyAt(instrument.id, windows, published))?.bars, [
		{ ...candle, availableAt: published }
	]);
});

test('a partial, failed, or fixture job cannot publish indexed prices', async () => {
	const partial = await stage(bar('2026-12-04', '2026-12-04T08:05:00.000Z'));
	await partial.fail();
	const failed = await stage(bar('2026-12-03', '2026-12-03T08:05:00.000Z'));
	const fixture = await stage(bar(session, observed));
	await fixture.finish(published);
	// Exercise the read boundary even if these job records already carry valid page and index rows.
	await db.batch([
		db
			.prepare("UPDATE market_daily_scans SET status = 'failed', lease_token = NULL WHERE id = ?")
			.bind(failed.part.jobId),
		db
			.prepare("UPDATE market_daily_scans SET mode = 'fixture' WHERE id = ?")
			.bind(fixture.part.jobId)
	]);

	assert.deepEqual(await history.listInstruments(), []);
	assert.equal(await history.getInstrument(instrument.id), null);
	assert.equal(await history.history(instrument.id), null);
	assert.equal(await history.historyAt(instrument.id, windows, published), null);
	assert.deepEqual(await history.listHistoryMonths(instrument.id), []);
});

test('manual and scheduled observations share one session and respect publication cutoffs', async () => {
	const early = bar(session, open, 'early', 101);
	const scheduled = bar(session, observed);
	const scan = await stage(scheduled);
	await saveManual(early, open);
	assert.equal(await history.historyAt(instrument.id, windows, observed), null);

	await scan.finish(published);
	const correctedAt = `${session}T08:20:00.000Z`;
	const correctionPublished = `${session}T08:30:00.000Z`;
	const correction = bar(session, correctedAt, 'manual-correction', 114);
	await saveManual(correction, correctionPublished);
	await scan.replay();

	assert.deepEqual((await history.historyAt(instrument.id, windows, correctedAt))?.bars, [
		{ ...scheduled, availableAt: published }
	]);
	assert.deepEqual((await history.historyAt(instrument.id, windows, correctionPublished))?.bars, [
		{ ...correction, availableAt: correctionPublished }
	]);
	assert.deepEqual(await history.history(instrument.id), {
		instrument,
		bars: [correction],
		totalSessions: 1,
		limited: false,
		lastObservedAt: correctedAt
	});
	// An older price imported later cannot displace either selection.
	const older = bar(session, `${session}T08:04:00.000Z`, 'older', 100);
	await saveManual(older, `${session}T08:40:00.000Z`);
	assert.deepEqual((await history.history(instrument.id))?.bars, [correction]);
});

test('a late scheduled publication cannot supersede a more recent manual price observation', async () => {
	const scheduled = bar(session, observed);
	const scan = await stage(scheduled);
	const revisedAt = `${session}T08:15:00.000Z`;
	const revised = bar(session, revisedAt, 'manual-correction', 114);
	await saveManual(revised, revisedAt);
	await scan.finish(`${session}T08:30:00.000Z`);

	assert.deepEqual((await history.history(instrument.id))?.bars, [revised]);
	assert.deepEqual(
		(await history.historyAt(instrument.id, windows, `${session}T08:30:00.000Z`))?.bars,
		[revised]
	);
});

test('scheduled history refuses bytes or row positions that disagree with its durable index', async () => {
	const candle = bar(session, observed);
	const scan = await stage(candle, {
		masterPages: [[supported(instrument), supported(other)]],
		priceRows: [raw(other.symbol, candle), raw(instrument.symbol, candle)]
	});
	await scan.finish(published);
	const { key, jobId } = scan.part;
	const saved = await bucket.get(key);
	assert.ok(saved);
	const original = await saved.arrayBuffer();
	await bucket.put(key, 'damaged');
	await assert.rejects(history.history(instrument.id), /corrupt|hash/i);
	await bucket.put(key, original);
	await db
		.prepare(
			'UPDATE market_jquants_price_entries SET item_offset = 0 WHERE job_id = ? AND code = ?'
		)
		.bind(jobId, instrument.symbol)
		.run();
	await assert.rejects(history.history(instrument.id), /match|offset|position|index/i);
});

test('monthly compaction makes a full analysis window available with scheduled bars', async () => {
	const month = '2026-06';
	const from = `${month}-01`;
	const to = `${month}-30`;
	const calendar = exchangeSessions('JP', from, to);
	assert.ok(calendar);
	assert.equal(calendar.length, 22);
	const last = calendar.at(-1)?.date;
	assert.ok(last);
	const cutoff = `${last}T09:00:00.000Z`;
	const earlier = exchangeSessions('JP', '2025-01-01', '2026-05-31')?.slice(-279);
	assert.equal(earlier?.length, 279);
	await history.save({
		instrument,
		bars: earlier.map(({ date }) => bar(date, `${date}T08:05:00.000Z`, 'manual')),
		from: earlier[0].date,
		to: '2026-05-31',
		requests: 1,
		observedAt: `${from}T08:00:00.000Z`
	});
	for (const { date } of calendar) {
		const scan = await stage(bar(date, `${date}T08:05:00.000Z`));
		await scan.finish(`${date}T08:10:00.000Z`);
	}
	assert.equal((await history.history(instrument.id, 400, { from, to }))?.limited, true);
	assert.equal(
		(await prepareMarketAnalysisInput(history, instrument, last, cutoff)).preparation.state,
		'history_read_limit'
	);
	assert.equal((await history.compactMonth(instrument.id, month)).status, 'compacted');
	assert.equal((await history.listHistoryMonths(instrument.id))[0], month);

	const compacted = await history.history(instrument.id, 400, { from, to });
	assert.deepEqual(
		compacted?.bars.map(({ session }) => session),
		calendar.map(({ date }) => date)
	);
	assert.equal(compacted?.limited, false);
	const { preparation, input } = await prepareMarketAnalysisInput(
		history,
		instrument,
		last,
		cutoff
	);
	assert.deepEqual(preparation, {
		state: 'bars_ready',
		session: last,
		requiredSessions: 301,
		confirmedSessions: 301
	});
	assert.equal(input?.instruments[0].bars.length, 301);
	assert.equal(input?.instruments[0].bars.at(-1)?.available_at, `${last}T08:10:00.000Z`);
});
