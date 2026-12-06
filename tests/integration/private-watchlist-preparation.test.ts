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

function fixture(t: TestContext, missingBenchmark = false) {
	const sqlite = new DatabaseSync(':memory:');
	t.after(() => sqlite.close());
	for (const name of [
		'002_analysis_batch.sql',
		'012_market_watchlist.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'022_private_watchlist_preparation.sql'
	]) {
		sqlite.exec(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
	}
	const db = {
		prepare(sql: string) {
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
		waitForWrite: null as (() => Promise<void>) | null
	};
	const bucket = {
		get: async (key: string) => {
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
			assert.equal(asOf, cutoff);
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
		store: new PrivateWatchlistPreparationStore(db, bucket, { history, now: () => clock.now })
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
	assert.deepEqual(prepared?.instrumentIds, [first, second, unavailable]);
	assert.deepEqual(
		prepared?.stocks.map(({ asOf }) => asOf),
		[`${session}T08:31:00.000Z`, `${session}T08:32:00.000Z`]
	);
	assert.equal(prepared?.benchmark.input.as_of, `${session}T08:30:00.000Z`);
	assert.equal(objects.size, 3);
	assert.deepEqual(await store.advance(preparation.id), final);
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
