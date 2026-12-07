import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import type { AnalysisBucket } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import {
	PrivateWatchlistPreparationStore,
	privateWatchlistLimit
} from '../../apps/web/src/lib/server/v03/watchlist-preparation.ts';

const session = '2026-12-07';
const cutoff = `${session}T09:00:00.000Z`;
const topix = 'jquants:TOPIX';
const first = 'jquants:11110';
const second = 'jquants:22220';
const unavailable = 'jquants:33330';

function symbol(id: string): Instrument {
	return {
		id,
		provider: 'jquants',
		symbol: id.split(':')[1],
		market: 'JP',
		mic: 'XTKS',
		timezone: 'Asia/Tokyo',
		currency: 'JPY',
		name: id,
		asset: id === topix ? 'index' : 'stock'
	};
}

function fixture(
	t: TestContext,
	missingBenchmark = false,
	beforeProgress?: (sqlite: DatabaseSync) => void,
	maxInstruments?: number
) {
	const sqlite = new DatabaseSync(':memory:');
	t.after(() => sqlite.close());
	for (const name of [
		'002_analysis_batch.sql',
		'012_market_watchlist.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'022_private_watchlist_preparation.sql',
		'024_watchlist_chunk_inputs.sql'
	]) {
		sqlite.exec(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
	}
	beforeProgress?.(sqlite);
	sqlite.exec(
		readFileSync(
			new URL('../../migrations/034_watchlist_preparation_progress.sql', import.meta.url),
			'utf8'
		)
	);
	const queries: string[] = [];
	const db = {
		prepare(sql: string) {
			queries.push(sql);
			const statement = sqlite.prepare(sql);
			let values: SQLInputValue[] = [];
			return {
				bind(...bound: SQLInputValue[]) {
					values = bound;
					return this;
				},
				all: async () => ({ results: statement.all(...values) }),
				first: async () => statement.get(...values) ?? null,
				run: async () => statement.run(...values)
			};
		},
		async batch(statements: { run(): Promise<unknown> }[]) {
			sqlite.exec('BEGIN');
			try {
				const result = await Promise.all(statements.map((statement) => statement.run()));
				sqlite.exec('COMMIT');
				return result;
			} catch (error) {
				sqlite.exec('ROLLBACK');
				throw error;
			}
		}
	} as unknown as D1Database;
	const objects = new Map<string, ArrayBuffer>();
	const clock = { now: Date.parse(cutoff) };
	const faults = {
		throwFor: '',
		revision: 'initial',
		reads: 0,
		waitForWrite: null as (() => Promise<void>) | null
	};
	const bucket = {
		get: async (key: string) => {
			faults.reads++;
			const bytes = objects.get(key);
			return bytes ? { body: new Blob([bytes]).stream() } : null;
		},
		put: async (key: string, bytes: ArrayBuffer) => {
			if (!objects.has(key)) objects.set(key, bytes);
			await faults.waitForWrite?.();
		}
	} as unknown as AnalysisBucket;
	const calls: string[] = [];
	const history: NonNullable<
		ConstructorParameters<typeof PrivateWatchlistPreparationStore>[2]
	>['history'] = {
		getInstrument: async (id) => (id === topix && missingBenchmark ? null : symbol(id)),
		async historyAt(id, windows, asOf) {
			calls.push(id);
			assert.ok(asOf >= cutoff);
			assert.equal(windows.length, 301);
			if (faults.throwFor === id) throw new Error('temporary artifact error');
			if (id === unavailable) return null;
			const observedAt = `${session}T08:${id === topix ? '30' : id === first ? '31' : '32'}:00.000Z`;
			const schedule = exchangeSessions('JP', '2025-01-01', session);
			assert.ok(schedule);
			const bars = schedule.slice(-301).map(({ date }, offset): Bar => ({
				session: date,
				open: 200,
				high: 202,
				low: 198,
				close: 200,
				volume: id === topix ? null : 500_000,
				adjustedClose: null,
				basis: 'raw',
				availableAt: observedAt,
				revision: `${faults.revision}:${offset}`,
				adjustment: { kind: 'none', factor: 1 }
			}));
			return {
				instrument: symbol(id),
				bars,
				lastObservedAt: observedAt,
				totalSessions: bars.length,
				limited: false
			};
		}
	};
	return {
		sqlite,
		objects,
		calls,
		faults,
		clock,
		queries,
		store: new PrivateWatchlistPreparationStore(db, bucket, {
			history,
			now: () => clock.now,
			maxInstruments
		})
	};
}

test('freezes enabled symbols, prepares one immutable part per request, and retains exclusions', async (t) => {
	const { sqlite, calls, store, objects } = fixture(t);
	sqlite.exec(
		`INSERT INTO market_watchlist VALUES ('jquants','33330',1), ('jquants','22220',1), ('jquants','11110',1), ('jquants','44440',0), ('eodhd','AAPL',1)`
	);
	const preparation = await store.create(session, cutoff);
	assert.deepEqual(preparation.instrumentIds, [first, second, unavailable]);
	assert.equal(preparation.remaining, 3);
	assert.equal(preparation.status, 'preparing');
	assert.deepEqual(calls, []);
	sqlite.exec(
		`UPDATE market_watchlist SET enabled = 0 WHERE symbol = '11110'; INSERT INTO market_watchlist VALUES ('jquants','55550',1)`
	);
	await Promise.all([store.advance(preparation.id), store.advance(preparation.id)]);
	assert.deepEqual(calls, [topix]);
	assert.equal(await store.readPrepared(preparation.id), null);
	await store.advance(preparation.id);
	assert.deepEqual(calls, [topix, first]);
	await store.advance(preparation.id);
	const final = await store.advance(preparation.id);
	assert.equal(final?.status, 'ready');
	assert.deepEqual(final?.exclusions, [
		{ instrumentId: unavailable, reason: 'confirmed_history_short' }
	]);
	assert.equal(final?.remaining, 0);
	const prepared = await store.readPrepared(preparation.id);
	assert.equal(await store.readChunkPlan(preparation.id), null);
	assert.deepEqual(prepared?.instrumentIds, [first, second, unavailable]);
	assert.deepEqual(
		prepared?.stocks.map(({ asOf }) => asOf),
		[`${session}T08:31:00.000Z`, `${session}T08:32:00.000Z`]
	);
	assert.equal(prepared?.benchmark.input.as_of, `${session}T08:30:00.000Z`);
	assert.equal(objects.size, 3);
	assert.deepEqual(await store.advance(preparation.id), final);
});

test('builds deterministic metadata-only plans and safely reads canonical v2 input', async (t) => {
	const { sqlite, faults, store, objects } = fixture(t);
	const add = sqlite.prepare(`INSERT INTO market_watchlist VALUES ('jquants',?,1)`);
	const symbols = ['11110', '22220', '44440', '55550', '66660', '77770'];
	for (const symbol of symbols) add.run(symbol);
	const first = await store.create(session, cutoff);
	assert.equal(await store.readChunkPlan(first.id), null);
	for (let part = 0; part <= symbols.length; part++) await store.advance(first.id);
	const plan = await store.readChunkPlan(first.id);
	assert.ok(plan);
	assert.equal(plan.version, 2);
	assert.equal(plan.asOf, `${session}T08:32:00.000Z`);
	assert.equal(plan.inputCutoffAt, cutoff);
	assert.deepEqual(
		plan.instrumentIds,
		symbols.map((symbol) => `jquants:${symbol}`)
	);
	assert.deepEqual(
		plan.stocks.map(({ instrumentId }) => instrumentId),
		plan.instrumentIds
	);
	assert.ok(plan.stocks.every(({ calendarHash }) => calendarHash === plan.benchmark.calendarHash));
	assert.equal(faults.reads, 0);
	assert.equal(objects.size, 7);
	assert.ok([...objects.keys()].every((key) => !key.includes(first.id)));
	const topixInput = await store.readInputRef(plan.benchmark);
	assert.equal(topixInput.input.as_of, `${session}T08:30:00.000Z`);
	const stockInput = await store.readInputRef(plan.stocks[0]);
	assert.equal(stockInput.wire.instruments[0].bars.length, 301);
	await assert.rejects(store.readInputRef({ ...plan.stocks[0], instrumentId: 'jquants:99990' }));
	await assert.rejects(store.readInputRef({ ...plan.stocks[0], calendarHash: '0'.repeat(64) }));
	const replay = await store.create(session, `${session}T09:05:00.000Z`);
	assert.notEqual(replay.id, first.id);
	for (let part = 0; part <= symbols.length; part++) await store.advance(replay.id);
	const replayed = await store.readChunkPlan(replay.id);
	assert.deepEqual(replayed?.stocks, plan.stocks);
	assert.deepEqual(replayed?.benchmark, plan.benchmark);
	assert.equal(replayed?.asOf, plan.asOf);
	assert.equal(objects.size, 7);

	sqlite.exec(`UPDATE market_watchlist SET enabled = 0 WHERE symbol = '77770'`);
	add.run('33330');
	const withExclusion = await store.create(session, cutoff);
	for (let part = 0; part <= symbols.length; part++) await store.advance(withExclusion.id);
	const excludedPlan = await store.readChunkPlan(withExclusion.id);
	assert.equal(excludedPlan?.stocks.length, 5);
	assert.deepEqual(excludedPlan?.exclusions, [
		{ instrumentId: unavailable, reason: 'confirmed_history_short' }
	]);
	const late = `${session}T09:30:00.000Z`;
	sqlite
		.prepare(
			`UPDATE private_watchlist_preparation_parts SET observed_at = ?
		WHERE preparation_id = ? AND instrument_id = ?`
		)
		.run(late, first.id, plan.stocks[0].instrumentId);
	await assert.rejects(store.readChunkPlan(first.id), /cutoff/);
});

test('keeps a transient failure retryable and fences stock preparation without TOPIX', async (t) => {
	const { sqlite, faults, store } = fixture(t);
	sqlite.exec(`INSERT INTO market_watchlist VALUES ('jquants','11110',1)`);
	const preparation = await store.create(session, cutoff);
	faults.throwFor = topix;
	await assert.rejects(store.advance(preparation.id), /temporary artifact error/);
	assert.equal((await store.get(preparation.id))?.benchmarkStatus, 'pending');
	faults.throwFor = '';
	assert.equal((await store.advance(preparation.id))?.benchmarkStatus, 'ready');
	assert.equal((await store.advance(preparation.id))?.status, 'ready');

	const missing = fixture(t, true);
	missing.sqlite.exec(`INSERT INTO market_watchlist VALUES ('jquants','11110',1)`);
	const other = await missing.store.create(session, cutoff);
	const blocked = await missing.store.advance(other.id);
	assert.equal(blocked?.status, 'blocked');
	assert.equal(blocked?.benchmarkExclusion, 'private_analysis_instrument_not_found');
	assert.equal(await missing.store.readPrepared(other.id), null);
	assert.deepEqual(await missing.store.advance(other.id), blocked);
	assert.deepEqual(missing.calls, []);
});

test('rejects an empty or oversized equity scope before reading history', async (t) => {
	const { sqlite, calls, store } = fixture(t);
	await assert.rejects(store.create(session, cutoff), { code: 'watchlist_empty' });
	for (let index = 0; index <= privateWatchlistLimit; index++) {
		sqlite
			.prepare(`INSERT INTO market_watchlist VALUES ('jquants',?,1)`)
			.run(String(12340 + index));
	}
	await assert.rejects(store.create(session, cutoff), { code: 'watchlist_limit' });
	assert.deepEqual(calls, []);
});

test('can freeze a larger roster when an isolated caller explicitly sets a higher limit', async (t) => {
	const max = privateWatchlistLimit + 1;
	const { sqlite, calls, store } = fixture(t, false, undefined, max);
	for (let index = 0; index < max; index++) {
		sqlite
			.prepare("INSERT INTO market_watchlist VALUES ('jquants',?,1)")
			.run(String(12340 + index));
	}
	const progress = await store.createProgress(session, cutoff);
	assert.equal(progress.requested, max);
	assert.equal(progress.remaining, max);
	assert.deepEqual(calls, []);
});

test('an expired part lease cannot overwrite a completed replacement attempt', async (t) => {
	const { sqlite, faults, clock, store } = fixture(t);
	sqlite.exec(`INSERT INTO market_watchlist VALUES ('jquants','11110',1)`);
	const preparation = await store.create(session, cutoff);
	const gate = new EventEmitter();
	const staged = once(gate, 'staged');
	const resume = once(gate, 'resume');
	faults.waitForWrite = async () => {
		gate.emit('staged');
		await resume;
	};
	const expired = store.advance(preparation.id);
	await staged;
	assert.equal((await store.get(preparation.id))?.active, true);
	clock.now += 120_001;
	faults.waitForWrite = null;
	faults.revision = 'replacement';
	const replacement = await store.advance(preparation.id);
	assert.equal(replacement?.benchmarkStatus, 'ready');
	gate.emit('resume');
	await expired;
	await store.advance(preparation.id);
	const finished = await store.readPrepared(preparation.id);
	assert.equal(finished?.benchmark.input.benchmark_bars?.at(-1)?.revision, 'replacement:300');
});

test('resumes the latest preparation and its matching queued run', async (t) => {
	const { sqlite, store } = fixture(t);
	assert.equal(await store.latest(), null);
	sqlite.exec(`INSERT INTO market_watchlist VALUES ('jquants','11110',1)`);
	const older = await store.create(session, cutoff);
	const recent = await store.create(session, `${session}T09:00:01.000Z`);
	assert.equal((await store.latest())?.id, recent.id);
	assert.equal((await store.get(older.id))?.runKey, null);
	const insert = sqlite.prepare(`INSERT INTO analysis_runs
		(run_key, source, scope, market, session_date, input_manifest_hash, input_cutoff_at,
		feature_version, strategy_version, eligible_ids_json, eligible_count, status, created_at)
		VALUES (?, 'private', ?, ?, ?, 'test', ?, 'test', 'test', '[]', 0, 'queued', ?)`);
	const keys = ['a', 'b', 'c', 'd', 'e', 'f'].map((part) => part.repeat(64));
	const [runKey, otherRun, wrongScope, wrongMarket, wrongDate, missing] = keys;
	insert.run(runKey, 'watchlist', 'JP', session, cutoff, cutoff);
	insert.run(otherRun, 'watchlist', 'JP', session, cutoff, cutoff);
	insert.run(wrongScope, 'default', 'JP', session, cutoff, cutoff);
	insert.run(wrongMarket, 'watchlist', 'US', session, cutoff, cutoff);
	insert.run(wrongDate, 'watchlist', 'JP', '2026-12-04', cutoff, cutoff);
	for (const invalid of [wrongScope, wrongMarket, wrongDate, missing]) {
		await assert.rejects(store.attachRun(recent.id, invalid), /attach/i);
	}
	await store.attachRun(recent.id, runKey);
	await store.attachRun(recent.id, runKey);
	await assert.rejects(store.attachRun(recent.id, otherRun), /attach/i);
	assert.equal((await store.latest())?.runKey, runKey);
	sqlite.prepare('DELETE FROM analysis_runs WHERE run_key = ?').run(runKey);
	assert.equal((await store.latest())?.runKey, null);
});

test('uses compact progress with the same ready and excluded counts as the frozen preparation', async (t) => {
	const { sqlite, store } = fixture(t);
	sqlite.exec("INSERT INTO market_watchlist VALUES ('jquants','11110',1), ('jquants','33330',1)");
	const created = await store.createProgress(session, cutoff);
	assert.equal(created.requested, 2);
	assert.equal(created.excluded, 0);
	assert.equal(created.remaining, 2);
	assert.equal(created.benchmarkStatus, 'pending');
	assert.deepEqual(await store.latestProgress(), created);
	await Promise.all([store.advanceProgress(created.id), store.advanceProgress(created.id)]);
	assert.equal((await store.getProgress(created.id))?.benchmarkStatus, 'ready');
	await store.advanceProgress(created.id);
	const finished = await store.advanceProgress(created.id);
	assert.ok(finished);
	assert.equal(finished.status, 'ready');
	assert.equal(finished.ready, 1);
	assert.equal(finished.excluded, 1);
	assert.equal(finished.remaining, 0);
	assert.equal(await store.getAttachedRunKey(created.id), null);
	assert.deepEqual(await store.listExclusions(created.id), {
		items: [{ instrumentId: unavailable, reason: 'confirmed_history_short' }],
		nextAfter: null
	});
	assert.deepEqual((await store.get(created.id))?.instrumentIds, [first, unavailable]);
});

test('backfills an older 4,000-stock preparation and advances only the indexed remaining position', async (t) => {
	const id = '4'.repeat(64);
	const { sqlite, calls, queries, store } = fixture(t, false, (sqlite) => {
		sqlite
			.prepare(
				`INSERT INTO private_watchlist_preparations (id, session_date, input_cutoff_at, input_version)
			VALUES (?, ?, ?, 2)`
			)
			.run(id, session, cutoff);
		sqlite
			.prepare(
				`WITH RECURSIVE positions(position) AS (
			SELECT 0 UNION ALL SELECT position + 1 FROM positions WHERE position < 4000
		)
		INSERT INTO private_watchlist_preparation_parts
			(preparation_id, position, instrument_id, status, artifact_hash, reason)
		SELECT ?, position, CASE WHEN position = 0 THEN 'jquants:TOPIX' ELSE 'jquants:' || (10000 + position) END,
			CASE WHEN position = 4000 THEN 'pending' WHEN position BETWEEN 1 AND 249 THEN 'excluded' ELSE 'ready' END,
			CASE WHEN position = 0 OR position BETWEEN 250 AND 3999 THEN 'fixture-artifact' END,
			CASE WHEN position BETWEEN 1 AND 249 THEN 'confirmed_history_short' END
		FROM positions`
			)
			.run(id);
	});
	const progress = await store.getProgress(id);
	assert.ok(progress);
	assert.equal(progress.requested, 4000);
	assert.equal(progress.ready, 3750);
	assert.equal(progress.excluded, 249);
	assert.equal(progress.remaining, 1);
	assert.equal(progress.benchmarkStatus, 'ready');
	assert.deepEqual(await store.latestProgress(), progress);
	const firstPage = await store.listExclusions(id);
	assert.equal(firstPage.items.length, 50);
	assert.equal(firstPage.items[0].instrumentId, 'jquants:10001');
	assert.equal(firstPage.nextAfter, 50);
	const page = await store.listExclusions(id, firstPage.nextAfter ?? undefined);
	assert.equal(page.items[0].instrumentId, 'jquants:10051');
	assert.equal(page.nextAfter, 100);
	assert.equal((await store.listExclusions(id, 200)).items.length, 49);
	assert.equal((await store.listExclusions(id, 200)).nextAfter, null);

	const after = await store.advanceProgress(id);
	assert.equal(after?.status, 'ready');
	assert.equal(after.ready, 3751);
	assert.equal(after.excluded, 249);
	assert.equal(after.remaining, 0);
	assert.deepEqual(calls, ['jquants:14000']);
	assert.ok(!queries.some((query) => query.includes('SELECT part.*')));
	const plan = (sql: string | undefined, ...parameters: SQLInputValue[]) => {
		assert.ok(sql);
		return sqlite
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.all(...parameters)
			.map(({ detail }) => detail)
			.join('\n');
	};
	assert.match(
		plan(
			queries.find((query) => query.includes("SET status = 'active'")),
			id,
			'token',
			cutoff,
			cutoff
		),
		/private_watchlist_preparation_unfinished/
	);
	assert.match(
		plan(
			queries.find((query) => query.includes('AS active')),
			id,
			cutoff
		),
		/private_watchlist_preparation_active/
	);
	assert.match(
		plan(
			queries.find((query) => query.includes('SELECT position, instrument_id, reason')),
			id,
			0,
			51
		),
		/private_watchlist_preparation_exclusions/
	);
});

test('a reclaimed stock lease moves compact counters only once', async (t) => {
	const { sqlite, faults, clock, store } = fixture(t);
	sqlite.exec("INSERT INTO market_watchlist VALUES ('jquants','11110',1)");
	const { id } = await store.createProgress(session, cutoff);
	await store.advanceProgress(id);
	const gate = new EventEmitter();
	const staged = once(gate, 'staged');
	const resume = once(gate, 'resume');
	faults.waitForWrite = async () => {
		gate.emit('staged');
		await resume;
	};
	const expired = store.advanceProgress(id);
	await staged;
	assert.equal((await store.getProgress(id))?.active, true);
	clock.now += 120_001;
	assert.equal((await store.getProgress(id))?.active, false);
	faults.waitForWrite = null;
	await store.advanceProgress(id);
	gate.emit('resume');
	await expired;
	const finished = await store.getProgress(id);
	assert.ok(finished);
	assert.equal(finished.status, 'ready');
	assert.equal(finished.remaining, 0);
	assert.equal(finished.ready, 1);
	assert.equal(finished.excluded, 0);
});
