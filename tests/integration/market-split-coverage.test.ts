import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketSplitStore } from '../../apps/web/src/lib/server/market-split-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
const instrumentId = 'eodhd:US:XYZ';
const first = '2026-10-30T23:00:00.000Z';
const second = '2026-10-31T01:00:00.000Z';
const future = '2099-12-01T00:00:02.000Z';
const later = '2099-12-01T00:09:00.000Z';
const window = { from: '2025-08-30', to: '2026-10-30', notBefore: first };
const broad = { from: '2025-08-01', to: '2026-10-31' };

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'010_market_import',
		'013_market_split_observations',
		'046_market_split_coverage'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${migration}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((part) => part.trim())
				.map((part) => db.prepare(part))
		);
	}
	await db
		.prepare("INSERT INTO market_instruments VALUES (?, 'eodhd','US','XYZ','{}',?)")
		.bind(instrumentId, first)
		.run();
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_split_coverage_confirmations'),
		db.prepare('DELETE FROM market_split_observations'),
		db.prepare('DELETE FROM market_split_revisions')
	]);
});

after(async () => runtime.dispose());

function save(store: MarketSplitStore, range = broad, observedAt = first) {
	return store.save({ instrumentId, ...range, observedAt, requests: 1, events: [] });
}

test('a full empty provider observation requires an explicit immutable owner confirmation at a later cutoff', async () => {
	let now = Date.parse(future);
	const store = new MarketSplitStore(db, () => now);
	const raw = await save(store);
	const observed = await store.analysisCoverage(instrumentId, window, first);
	assert.ok(observed);
	assert.deepEqual(observed, {
		...raw,
		observationOrder: observed.observationOrder,
		confirmedAt: null
	});
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, first, observed.observationOrder),
		true
	);
	assert.equal((await store.analysisCoverage(instrumentId, window, first))?.confirmedAt, null);
	assert.equal(
		(await store.analysisCoverage(instrumentId, window, '2099-12-01T00:00:01.999999Z'))
			?.confirmedAt,
		null
	);
	assert.equal((await store.analysisCoverage(instrumentId, window, future))?.confirmedAt, future);
	now = Date.parse(later);
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, later, observed.observationOrder),
		true
	);
	assert.equal((await store.analysisCoverage(instrumentId, window, later))?.confirmedAt, future);
	assert.equal(
		await store.analysisCoverage(
			instrumentId,
			{ ...window, notBefore: '2026-10-30T23:00:00.000001Z' },
			later
		),
		null
	);
});

test('a later partial overlap blocks an old wider confirmation while nonoverlapping evidence does not', async () => {
	const store = new MarketSplitStore(db, () => Date.parse(future));
	await save(store);
	const covering = await store.analysisCoverage(instrumentId, window, first);
	assert.ok(covering);
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, first, covering.observationOrder),
		true
	);

	await save(store, { from: '2025-07-01', to: '2025-08-29' }, second);
	assert.equal((await store.analysisCoverage(instrumentId, window, later))?.confirmedAt, future);
	await save(store, { from: '2026-06-01', to: '2026-10-31' }, second);
	assert.equal(await store.analysisCoverage(instrumentId, window, later), null);
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, later, covering.observationOrder),
		false
	);
	assert.equal(
		(await store.analysisCoverage(instrumentId, window, first))?.observationOrder,
		covering.observationOrder
	);

	const smaller = { ...window, from: '2026-07-01' };
	const partial = await store.analysisCoverage(instrumentId, smaller, later);
	assert.ok(partial);
	assert.equal(partial.confirmedAt, null);
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, smaller, later, partial.observationOrder),
		true
	);
	assert.equal((await store.analysisCoverage(instrumentId, smaller, later))?.confirmedAt, future);
	assert.equal(await store.analysisCoverage(instrumentId, window, later), null);
});

test('ties favor the new observation order, even with identical revision and concurrent verification retries', async () => {
	const store = new MarketSplitStore(db, () => Date.parse(future));
	await save(store);
	const one = await store.analysisCoverage(instrumentId, window, first);
	assert.ok(one);
	await save(store);
	const two = await store.analysisCoverage(instrumentId, window, first);
	assert.ok(two);
	assert.equal(two.revision, one.revision);
	assert.ok(two.observationOrder > one.observationOrder);
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, first, one.observationOrder),
		false
	);
	assert.deepEqual(
		await Promise.all([
			store.confirmAnalysisCoverage(instrumentId, window, first, two.observationOrder),
			store.confirmAnalysisCoverage(instrumentId, window, first, two.observationOrder)
		]),
		[true, true]
	);
	assert.equal(
		await db.prepare('SELECT count(*) FROM market_split_coverage_confirmations').first('count(*)'),
		1
	);
});

test('confirmation always checks the D1 wall clock even with an earlier application clock', async () => {
	const store = new MarketSplitStore(db, () => Date.parse(second));
	await save(store);
	const candidate = await store.analysisCoverage(instrumentId, window, first);
	assert.ok(candidate);
	const d1Clock = () =>
		db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS at").first<string>('at');
	const lower = await d1Clock();
	assert.equal(
		await store.confirmAnalysisCoverage(instrumentId, window, first, candidate.observationOrder),
		true
	);
	const result = await store.analysisCoverage(instrumentId, window, later);
	assert.ok(lower && result?.confirmedAt && result.confirmedAt >= lower);
});
