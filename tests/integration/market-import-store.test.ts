import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let store: MarketImportStore;

const instrument: Instrument = {
	id: 'eodhd:US:AAPL',
	provider: 'eodhd',
	symbol: 'AAPL',
	name: 'Apple Inc.',
	market: 'US',
	mic: 'XNAS',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'stock'
};
const firstObservation = '2026-08-23T00:00:00.000Z';
const secondObservation = '2026-08-24T00:00:00.000Z';
const thirdObservation = '2026-08-25T00:00:00.000Z';
const fourthObservation = '2026-08-26T00:00:00.000Z';

function bar(
	session: string,
	revision = 'original',
	close = 103,
	availableAt = firstObservation
): Bar {
	return {
		session,
		open: 100,
		high: 107,
		low: 98,
		close,
		volume: 12000,
		volumeBasis: 'split_adjusted',
		adjustedClose: null,
		basis: 'raw',
		revision,
		availableAt
	};
}

function input(bars: Bar[], observedAt = firstObservation) {
	return { instrument, bars, from: '2026-08-19', to: '2026-08-21', requests: 2, observedAt };
}

function gate() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

function pauseStage() {
	const entered = gate();
	const proceed = gate();
	const paused = new MarketImportStore(db, {
		get: bucket.get.bind(bucket),
		put: async (key, value, options) => {
			entered.release();
			await proceed.ready;
			return bucket.put(key, value, options);
		}
	});
	return { paused, entered: entered.ready, resume: proceed.release };
}

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const name of [
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	store = new MarketImportStore(db, bucket);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_history_archives'),
		db.prepare('DELETE FROM market_bar_observations'),
		db.prepare('DELETE FROM market_bar_revisions'),
		db.prepare('DELETE FROM market_import_jobs'),
		db.prepare('DELETE FROM market_instruments')
	]);
	const objects = (await bucket.list({ prefix: 'market-data/v1/' })).objects;
	if (objects.length) await bucket.delete(objects.map(({ key }) => key));
});

after(async () => runtime.dispose());

test('publishes provider history by session and stores an immutable artifact outside fixture storage', async () => {
	const earlier = bar('2026-08-19');
	const latest = bar('2026-08-21');
	const { id, ...summary } = await store.save(input([latest, earlier]));

	assert.deepEqual(summary, {
		instrument,
		from: '2026-08-19',
		to: '2026-08-21',
		requests: 2,
		observedAt: firstObservation,
		received: 2,
		stored: 2,
		duplicates: 0
	});
	assert.deepEqual(await store.listImports(), [{ id, ...summary }]);
	assert.deepEqual(await store.listInstruments(), [instrument]);
	assert.deepEqual(await store.getInstrument(instrument.id), instrument);
	assert.deepEqual(await store.history(instrument.id), {
		instrument,
		bars: [earlier, latest],
		totalSessions: 2,
		limited: false,
		lastObservedAt: firstObservation
	});
	assert.deepEqual(await store.history(instrument.id, 1), {
		instrument,
		bars: [latest],
		totalSessions: 2,
		limited: true,
		lastObservedAt: firstObservation
	});
	assert.deepEqual(
		await store.history(instrument.id, 400, { from: '2026-08-19', to: '2026-08-20' }),
		{
			instrument,
			bars: [earlier],
			totalSessions: 1,
			limited: false,
			lastObservedAt: firstObservation
		}
	);
	assert.equal(await store.history('fixture:AAPL'), null);
	const artifacts = (await bucket.list()).objects;
	assert.equal(artifacts.length, 1);
	assert.match(artifacts[0].key, /^market-data\/v1\//);
});

test('a reversion displays the original revision without duplicating or overwriting its prices', async () => {
	const initial = bar('2026-08-21');
	const corrected = bar('2026-08-21', 'corrected', 105, secondObservation);
	await store.save(input([initial]));
	const duplicate = await store.save(
		input([{ ...initial, availableAt: secondObservation }], secondObservation)
	);
	assert.deepEqual([duplicate.stored, duplicate.duplicates], [0, 1]);
	assert.deepEqual(await store.history(instrument.id), {
		instrument,
		bars: [initial],
		totalSessions: 1,
		limited: false,
		lastObservedAt: secondObservation
	});

	await store.save(input([corrected], secondObservation));
	assert.deepEqual((await store.history(instrument.id))?.bars, [corrected]);
	const reverted = await store.save(
		input([{ ...initial, availableAt: thirdObservation }], thirdObservation)
	);
	assert.deepEqual([reverted.stored, reverted.duplicates], [0, 1]);
	const history = await store.history(instrument.id);
	assert.deepEqual(history?.bars, [initial]);
	assert.equal(history?.lastObservedAt, thirdObservation);
	assert.equal((await bucket.list({ prefix: 'market-data/v1/' })).objects.length, 2);
});

test('an older observation committed late cannot supersede a more recent duplicate observation', async () => {
	const initial = bar('2026-08-21');
	const olderCorrection = bar('2026-08-21', 'corrected', 105, secondObservation);
	await store.save(input([initial]));
	await store.save(input([{ ...initial, availableAt: thirdObservation }], thirdObservation));
	await store.save(input([olderCorrection], secondObservation));
	const history = await store.history(instrument.id);
	assert.deepEqual(history?.bars, [initial]);
	assert.equal(history?.lastObservedAt, thirdObservation);
});

test('concurrent imports with the same prices share one immutable artifact', async () => {
	const initial = bar('2026-08-21');
	const { paused, entered, resume } = pauseStage();
	const pending = paused.save(
		input([{ ...initial, availableAt: secondObservation }], thirdObservation)
	);
	await entered;
	const first = await store.save(input([initial], secondObservation)).finally(resume);
	const results = [first, await pending];
	assert.deepEqual(results.map(({ stored }) => stored).sort(), [0, 1]);
	assert.deepEqual(results.map(({ duplicates }) => duplicates).sort(), [0, 1]);
	assert.equal((await bucket.list({ prefix: 'market-data/v1/' })).objects.length, 1);
	assert.deepEqual(await store.history(instrument.id), {
		instrument,
		bars: [initial],
		totalSessions: 1,
		limited: false,
		lastObservedAt: secondObservation
	});
});

test('a concurrent replay of an import ID keeps the committed metadata and observations', async () => {
	const initial = bar('2026-08-21');
	const id = 'daily/eodhd/job/AAPL';
	const { paused, entered, resume } = pauseStage();
	const changed = { ...instrument, name: 'Losing writer metadata' };
	const pending = paused.save(
		{
			...input([bar('2026-08-21', 'corrected', 105, thirdObservation)], thirdObservation),
			instrument: changed
		},
		{ id }
	);
	await entered;
	const committed = await store.save(input([initial]), { id }).finally(resume);
	assert.deepEqual(await pending, committed);
	assert.deepEqual(await store.getImport(id), committed);
	assert.deepEqual(await store.save(input([], fourthObservation), { id }), committed);
	await assert.rejects(
		store.save({ ...input([]), from: '2026-08-20' }, { id }),
		/different instrument or date range/
	);
	assert.deepEqual(await store.listImports(), [committed]);
	assert.deepEqual((await store.history(instrument.id))?.bars, [initial]);
	assert.deepEqual(await store.getInstrument(instrument.id), instrument);
	assert.equal(await store.getImport('missing-import'), null);
});

test('overlapping jobs use price-page times independently for each session', async () => {
	const earlyPage = bar('2026-08-19');
	const latePage = bar('2026-08-21', 'late', 106, thirdObservation);
	const overlappingFirst = bar('2026-08-19', 'overlap', 104, secondObservation);
	const overlappingSecond = bar('2026-08-21', 'overlap', 104, secondObservation);
	const { paused, entered, resume } = pauseStage();
	const pending = paused.save(input([earlyPage, latePage], fourthObservation));
	await entered;
	await store.save(input([overlappingFirst, overlappingSecond], thirdObservation)).finally(resume);
	await pending;

	assert.deepEqual((await store.history(instrument.id))?.bars, [overlappingFirst, latePage]);
	assert.equal((await store.history(instrument.id))?.lastObservedAt, thirdObservation);
});

test('historyAt requires a post-close price page from an import completed by the cutoff', async () => {
	const session = '2026-08-21';
	const windows = [{ session, notBefore: '2026-08-21T23:00:00.000Z' }];
	const early = bar(session, 'original', 103, '2026-08-21T22:59:59.999Z');
	await store.save(input([early], firstObservation));
	assert.equal(await store.historyAt(instrument.id, windows, firstObservation), null);

	const confirmedInstrument = { ...instrument, name: 'Name at confirmation' };
	const confirmed = { ...early, availableAt: '2026-08-23T12:00:00.000Z' };
	const repeated = await store.save({
		...input([confirmed], secondObservation),
		instrument: confirmedInstrument
	});
	assert.deepEqual([repeated.stored, repeated.duplicates], [0, 1]);
	assert.equal(await store.historyAt(instrument.id, windows, confirmed.availableAt), null);

	const corrected = bar(session, 'correction', 105, '2026-08-24T12:00:00.000Z');
	const correctedInstrument = { ...instrument, name: 'Name after correction' };
	await store.save({
		...input([corrected], thirdObservation),
		instrument: correctedInstrument
	});
	assert.deepEqual(await store.historyAt(instrument.id, windows, corrected.availableAt), {
		instrument: confirmedInstrument,
		bars: [{ ...confirmed, availableAt: secondObservation }],
		totalSessions: 1,
		limited: false,
		lastObservedAt: secondObservation
	});
	assert.deepEqual(await store.historyAt(instrument.id, windows, thirdObservation), {
		instrument: correctedInstrument,
		bars: [{ ...corrected, availableAt: thirdObservation }],
		totalSessions: 1,
		limited: false,
		lastObservedAt: thirdObservation
	});
	assert.deepEqual((await store.history(instrument.id))?.bars, [corrected]);
});

test('latest imports include every instrument with bars and disregard empty jobs', async () => {
	const another = { ...instrument, id: 'eodhd:US:MSFT', symbol: 'MSFT', name: 'Microsoft Corp.' };
	const daily = [bar('2026-08-21')];
	await store.save(input(daily));
	const latest = await store.save(input(daily, thirdObservation));
	const otherJob = await store.save({ ...input(daily, secondObservation), instrument: another });
	await store.save(input(daily, firstObservation));
	await store.save(input([], fourthObservation));

	assert.deepEqual(await store.listLatestImports(), [latest, otherJob]);
	assert.equal((await store.listImports(1))[0].received, 0);
});

test('an empty import records its request count without exposing an empty chart', async () => {
	const summary = await store.save(input([]));
	assert.deepEqual(
		[summary.requests, summary.received, summary.stored, summary.duplicates],
		[2, 0, 0, 0]
	);
	assert.deepEqual(await store.listImports(), [summary]);
	assert.deepEqual(await store.listInstruments(), []);
	assert.equal(await store.getInstrument(instrument.id), null);
	assert.equal(await store.history(instrument.id), null);
	assert.deepEqual((await bucket.list({ prefix: 'market-data/v1/' })).objects, []);
});

test('history returns the latest contiguous sessions when its artifact limit is reached', async () => {
	const bars = Array.from({ length: 21 }, (_, index) =>
		bar(`2026-08-${String(index + 1).padStart(2, '0')}`)
	);
	for (const item of bars) {
		await store.save({ ...input([item]), from: item.session, to: item.session });
	}
	assert.deepEqual(await store.history(instrument.id), {
		instrument,
		bars: bars.slice(1),
		totalSessions: 21,
		limited: true,
		lastObservedAt: firstObservation
	});
});

test('month compaction keeps historical revisions readable within the artifact limit', async () => {
	const bars = Array.from({ length: 21 }, (_, index) =>
		bar(`2026-08-${String(index + 1).padStart(2, '0')}`)
	);
	for (const item of bars) {
		await store.save({ ...input([item]), from: item.session, to: item.session });
	}
	const corrected = bar('2026-08-21', 'corrected', 105, secondObservation);
	const correction = await store.save(input([corrected], secondObservation), { id: 'correction' });
	const windows = bars.map(({ session }) => ({ session, notBefore: firstObservation }));
	const auditBefore = await store.listImports(100);
	const originalKeys = new Set((await bucket.list()).objects.map(({ key }) => key));
	const retrieved: string[] = [];
	const counted = new MarketImportStore(db, {
		get: (key) => {
			retrieved.push(key);
			return bucket.get(key);
		},
		put: bucket.put.bind(bucket)
	});
	assert.equal((await counted.history(instrument.id))?.limited, true);
	assert.equal(retrieved.length, 20);
	retrieved.length = 0;
	assert.deepEqual(await counted.compactMonth(instrument.id, '2026-08'), {
		instrumentId: instrument.id,
		month: '2026-08',
		status: 'compacted',
		revisions: 22,
		sourceArtifacts: 22
	});
	assert.equal(retrieved.length, 22);
	const compactedKeys = (await bucket.list()).objects.map(({ key }) => key);
	assert.equal(compactedKeys.filter((key) => originalKeys.has(key)).length, 22);
	assert.equal(compactedKeys.length, 23);

	retrieved.length = 0;
	assert.deepEqual(await counted.history(instrument.id), {
		instrument,
		bars: [...bars.slice(0, -1), corrected],
		totalSessions: 21,
		limited: false,
		lastObservedAt: secondObservation
	});
	assert.equal(retrieved.length, 1);
	assert.equal(originalKeys.has(retrieved[0]), false);
	assert.deepEqual(await counted.historyAt(instrument.id, windows, firstObservation), {
		instrument,
		bars,
		totalSessions: 21,
		limited: false,
		lastObservedAt: firstObservation
	});
	assert.equal(retrieved.length, 2);
	assert.deepEqual(await counted.listImports(100), auditBefore);
	assert.deepEqual(
		await counted.save(input([], thirdObservation), { id: 'correction' }),
		correction
	);
	assert.equal((await counted.compactMonth(instrument.id, '2026-08')).status, 'unchanged');
	assert.equal(retrieved.length, 2);

	const newCorrection = bar('2026-08-21', 'corrected-again', 106, thirdObservation);
	await counted.save(input([newCorrection], thirdObservation));
	retrieved.length = 0;
	assert.deepEqual(await counted.compactMonth(instrument.id, '2026-08'), {
		instrumentId: instrument.id,
		month: '2026-08',
		status: 'compacted',
		revisions: 23,
		sourceArtifacts: 2
	});
	assert.equal(retrieved.length, 2);
	assert.deepEqual((await counted.history(instrument.id))?.bars, [
		...bars.slice(0, -1),
		newCorrection
	]);
	assert.deepEqual((await counted.historyAt(instrument.id, windows, secondObservation))?.bars, [
		...bars.slice(0, -1),
		corrected
	]);
	assert.equal(retrieved.length, 4);
});

test('an older compaction cannot replace pointers published for a newer revision snapshot', async () => {
	const earlier = bar('2026-08-19');
	const latest = bar('2026-08-21');
	await store.save(input([earlier]));
	await store.save(input([latest]));
	const { paused, entered, resume } = pauseStage();
	const pending = paused.compactMonth(instrument.id, '2026-08');
	const corrected = bar('2026-08-21', 'corrected', 105, secondObservation);
	try {
		await Promise.race([entered, pending]);
		await store.save(input([corrected], secondObservation));
		assert.equal((await store.compactMonth(instrument.id, '2026-08')).status, 'compacted');
	} finally {
		resume();
	}
	assert.equal((await pending).status, 'unchanged');
	assert.deepEqual((await store.history(instrument.id))?.bars, [earlier, corrected]);
	assert.equal((await store.compactMonth(instrument.id, '2026-08')).sourceArtifacts, 1);
});

test('compaction refuses oversized months without reading or staging objects', async () => {
	const revisions = Array.from({ length: 33 }, (_, index) =>
		bar('2026-08-21', `revision-${index}`)
	);
	for (const item of revisions) {
		await store.save(input([item]));
	}
	const unreadable = new MarketImportStore(db, {
		get: () => assert.fail('oversized month must not read R2'),
		put: () => assert.fail('oversized month must not stage an artifact')
	});
	assert.deepEqual(await unreadable.compactMonth(instrument.id, '2026-08'), {
		instrumentId: instrument.id,
		month: '2026-08',
		status: 'limited',
		revisions: 33,
		sourceArtifacts: 33
	});
	assert.equal((await unreadable.compactMonth(instrument.id, '2026-09')).status, 'unchanged');
	await assert.rejects(
		unreadable.compactMonth(instrument.id, '2026-13'),
		/Invalid market history month/
	);
});

test('compaction bounds the number of revisions even when stored in few artifacts', async () => {
	const revisions = Array.from({ length: 367 }, (_, index) =>
		bar('2026-08-21', `revision-${index}`)
	);
	await store.save(input(revisions.slice(0, 366)));
	await store.save(input(revisions.slice(366)));
	const unreadable = new MarketImportStore(db, {
		get: () => assert.fail('oversized month must not read R2'),
		put: () => assert.fail('oversized month must not stage an artifact')
	});
	assert.deepEqual(await unreadable.compactMonth(instrument.id, '2026-08'), {
		instrumentId: instrument.id,
		month: '2026-08',
		status: 'limited',
		revisions: 367,
		sourceArtifacts: 2
	});
});

test('history months are unique, scoped to imported revisions and newest first', async () => {
	const another = { ...instrument, id: 'eodhd:US:MSFT', symbol: 'MSFT' };
	const bars = [bar('2025-10-31'), bar('2026-08-01'), bar('2026-08-21')];
	await store.save({ ...input(bars), from: '2025-10-31' });
	await store.save({ ...input([]), from: '2026-09-01', to: '2026-09-30' });
	await store.save({
		...input([bar('2026-07-01')]),
		instrument: another,
		from: '2026-07-01',
		to: '2026-07-01'
	});
	assert.deepEqual(await store.listHistoryMonths(instrument.id), ['2026-08', '2025-10']);
	assert.deepEqual(await store.listHistoryMonths(another.id), ['2026-07']);
	assert.deepEqual(await store.listHistoryMonths('missing'), []);
});

test('a staging failure leaves no history or completed job', async () => {
	const unavailable = new MarketImportStore(db, {
		get: bucket.get.bind(bucket),
		put: async () => {
			throw new Error('R2 unavailable');
		}
	});
	await assert.rejects(unavailable.save(input([bar('2026-08-21')])), /R2 unavailable/);
	assert.equal(await store.history(instrument.id), null);
	assert.deepEqual(await store.listImports(), []);
	assert.deepEqual(await store.listInstruments(), []);
});

test('a failed D1 transaction does not publish a staged artifact', async () => {
	await db
		.prepare(
			`
		CREATE TRIGGER market_import_block BEFORE UPDATE OF stored ON market_import_jobs
		BEGIN SELECT RAISE(ABORT, 'test rollback'); END
	`
		)
		.run();
	try {
		await assert.rejects(store.save(input([bar('2026-08-21')])), /test rollback/);
		assert.equal((await bucket.list({ prefix: 'market-data/v1/' })).objects.length, 1);
		assert.equal(await store.history(instrument.id), null);
		assert.deepEqual(await store.listImports(), []);
		assert.deepEqual(await store.listInstruments(), []);
	} finally {
		await db.prepare('DROP TRIGGER market_import_block').run();
	}
});
