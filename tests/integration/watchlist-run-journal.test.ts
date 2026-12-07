import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { WatchlistRunJournal } from '../../apps/web/src/lib/server/v03/watchlist-run-journal.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const date = '2026-12-01';
const timestamp = '2026-12-01T10:00:00.000Z';
const completeKey = 'a'.repeat(64);
const partialKey = 'b'.repeat(64);
const otherMarketKey = 'c'.repeat(64);
const singleKey = 'd'.repeat(64);
const fixtureKey = 'e'.repeat(64);
const terminalKey = 'f'.repeat(64);
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const file of ['002_analysis_batch', '020_analysis_source', '021_analysis_scope']) {
		const sql = await readFile(new URL(`../../migrations/${file}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}

	const failures = Object.fromEntries(
		Array.from({ length: 27 }, (_, index) => [
			`jquants:${String(10000 + index)}`,
			`feature_input_invalid_${index}`
		]).reverse()
	);
	const insert = db.prepare(
		`INSERT INTO analysis_runs (
			run_key, market, source, scope, session_date, input_manifest_hash, input_cutoff_at,
			feature_version, strategy_version, eligible_ids_json, eligible_count,
			status, attempts, completed_count, failed_count, candidate_count,
			failures_json, error, created_at, finished_at, published_at, retry_after_at
		 ) VALUES (?1, ?2, ?3, ?4, ?5, 'manifest', ?6, 'features/1', 'strategies/1',
			'["never return this"]', 27, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?6, ?14, ?15, ?16)`
	);
	const seed = (
		key: string,
		{ market = 'JP', source = 'private', scope = 'watchlist', status = 'queued' } = {}
	) =>
		insert.bind(
			key,
			market,
			source,
			scope,
			date,
			timestamp,
			status,
			status === 'queued' ? 0 : status === 'failed' ? 3 : 1,
			status === 'complete' ? 27 : 0,
			status === 'partial' || status === 'failed' ? 27 : 0,
			status === 'complete' ? 3 : 0,
			status === 'partial' ? JSON.stringify(failures) : '{}',
			status === 'failed' ? 'worker runtime exhausted' : null,
			status === 'queued' ? null : timestamp,
			status === 'complete' ? timestamp : null,
			status === 'partial' ? '2026-12-01T10:15:00.000Z' : null
		);
	await db.batch([
		seed(completeKey, { status: 'complete' }),
		seed(partialKey, { status: 'partial' }),
		seed(otherMarketKey, { market: 'US', status: 'complete' }),
		seed(singleKey, { scope: 'default', status: 'complete' }),
		seed(fixtureKey, { source: 'fixture', scope: 'default', status: 'complete' }),
		seed(terminalKey, { status: 'failed' }),
		...Array.from({ length: 26 }, (_, index) => seed((index + 1).toString(16).padStart(64, '0'))),
		db.prepare(
			`INSERT INTO analysis_publications (source, scope, market, run_sequence)
			SELECT source, scope, market, sequence FROM analysis_runs WHERE status = 'complete'`
		)
	]);
});

after(async () => {
	await runtime.dispose();
});

test('lists a 25-run keyset page and reads the current scoped JP publication independently of status', async () => {
	const journal = new WatchlistRunJournal(db);
	const first = await journal.list();
	assert.equal(first.items.length, 25);
	assert.equal(first.items[0].runKey, (26).toString(16).padStart(64, '0'));
	assert.ok(first.nextBefore);
	assert.deepEqual(first.publication, {
		runKey: completeKey,
		sessionDate: date,
		publishedAt: timestamp
	});
	assert.equal('eligibleInstrumentIds' in first.items[0], false);
	assert.equal('failures' in first.items[0], false);
	assert.equal('sequence' in first.items[0], false);
	const second = await journal.list({ before: first.nextBefore });
	assert.deepEqual(
		second.items.map(({ runKey }) => runKey),
		['1'.padStart(64, '0'), terminalKey, partialKey, completeKey]
	);
	assert.equal(second.nextBefore, null);
	assert.deepEqual(second.publication, first.publication);
	assert.deepEqual(
		(await journal.list({ status: 'partial' })).items.map(({ runKey }) => runKey),
		[partialKey]
	);
	assert.deepEqual(await journal.list({ status: 'complete', before: 1 }), {
		items: [],
		nextBefore: null,
		publication: first.publication
	});
});

test('returns sorted exact failure reasons and retry state only for private JP watchlist runs', async () => {
	const journal = new WatchlistRunJournal(db);
	const first = await journal.detail(partialKey);
	assert.ok(first);
	assert.equal(first.run.status, 'partial');
	assert.equal(first.run.failedCount, 27);
	assert.equal(first.canRetry, true);
	assert.equal(first.failures.items.length, 25);
	assert.deepEqual(first.failures.items[0], {
		instrumentId: 'jquants:10000',
		reason: 'feature_input_invalid_0'
	});
	assert.equal(first.failures.nextAfter, 'jquants:10024');
	const second = await journal.detail(partialKey, first.failures.nextAfter);
	assert.deepEqual(second?.failures, {
		items: [
			{ instrumentId: 'jquants:10025', reason: 'feature_input_invalid_25' },
			{ instrumentId: 'jquants:10026', reason: 'feature_input_invalid_26' }
		],
		nextAfter: null
	});
	const terminal = await journal.detail(terminalKey);
	assert.equal(terminal?.run.error, 'worker runtime exhausted');
	assert.equal(terminal?.canRetry, false);
	assert.deepEqual(terminal?.failures, { items: [], nextAfter: null });
	for (const foreign of [fixtureKey, singleKey, otherMarketKey, '0'.repeat(64)]) {
		assert.equal(await journal.detail(foreign), null);
	}
});
