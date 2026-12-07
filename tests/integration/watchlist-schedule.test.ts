import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import type { AnalysisBucket } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { PrivateWatchlistPreparationStore } from '../../apps/web/src/lib/server/v03/watchlist-preparation.ts';
import { PrivateWatchlistSchedule } from '../../apps/web/src/lib/server/v03/watchlist-schedule.ts';

const session = '2026-12-07';
const scanId = '00000000-0000-4000-8000-000000000001';
const topix = 'jquants:TOPIX';

function setup(t: TestContext) {
	const sql = new DatabaseSync(':memory:');
	t.after(() => sql.close());
	for (const migration of [
		'002_analysis_batch.sql',
		'012_market_watchlist.sql',
		'014_market_daily_scans.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'022_private_watchlist_preparation.sql',
		'023_private_watchlist_schedule.sql',
		'024_watchlist_chunk_inputs.sql',
		'034_watchlist_preparation_progress.sql',
		'056_private_analysis_artifact_intents.sql',
		'057_private_analysis_retention.sql'
	])
		sql.exec(readFileSync(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8'));
	sql.exec(`CREATE TABLE indexed_scans (id TEXT PRIMARY KEY);
		CREATE VIEW market_jquants_completed_scans AS SELECT scan.id, scan.session_date,
			strftime('%Y-%m-%dT%H:%M:%fZ', scan.available_at / 1000.0, 'unixepoch') AS completed_at
		FROM market_daily_scans AS scan JOIN indexed_scans USING (id)
		WHERE scan.mode = 'live' AND scan.provider = 'jquants' AND scan.exchange = 'JP' AND scan.status = 'complete';
		INSERT INTO market_watchlist VALUES ('jquants','11110',1);`);
	const db = {
		prepare(query: string) {
			const statement = sql.prepare(query);
			let params: SQLInputValue[] = [];
			return {
				bind(...values: SQLInputValue[]) {
					params = values;
					return this;
				},
				all: async () => ({ results: statement.all(...params) }),
				first: async () => statement.get(...params) ?? null,
				run: () =>
					statement.columns().length
						? { results: statement.all(...params) }
						: { meta: statement.run(...params), results: [] }
			};
		},
		async batch(statements: { run(): unknown }[]) {
			sql.exec('BEGIN');
			try {
				const result = statements.map((statement) => statement.run());
				sql.exec('COMMIT');
				return result;
			} catch (error) {
				sql.exec('ROLLBACK');
				throw error;
			}
		}
	} as unknown as D1Database;
	const objects = new Map<string, ArrayBuffer>();
	const input = { topixReady: false, failStock: false, afterWrite: null as (() => void) | null };
	const bucket = {
		get: async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { body: new Blob([bytes]).stream() } : null;
		},
		put: async (key: string, bytes: ArrayBuffer) => {
			if (!objects.has(key)) objects.set(key, bytes);
			input.afterWrite?.();
		}
	} as unknown as AnalysisBucket;
	const time = { now: Date.parse(`${session}T09:00:00.000Z`) };
	const observations: [string, string][] = [];
	function instrument(id: string): Instrument {
		return {
			id,
			symbol: id.split(':')[1],
			name: id,
			provider: 'jquants',
			market: 'JP',
			mic: 'XTKS',
			currency: 'JPY',
			timezone: 'Asia/Tokyo',
			asset: id === topix ? 'index' : 'stock'
		};
	}
	const prep = new PrivateWatchlistPreparationStore(db, bucket, {
		now: () => time.now,
		history: {
			getInstrument: async (id) => (id === topix && !input.topixReady ? null : instrument(id)),
			async historyAt(id, windows, asOf) {
				observations.push([id, asOf]);
				if (input.failStock && id !== topix) throw new Error('Storage error');
				const calendar = exchangeSessions('JP', '2025-01-01', session);
				assert.ok(calendar);
				assert.equal(windows.length, 301);
				const availableAt = `${session}T08:42:00.000Z`;
				const bars = calendar.slice(-301).map(({ date }, index): Bar => ({
					session: date,
					open: 200,
					high: 202,
					low: 198,
					close: 200,
					volume: id === topix ? null : 500_000,
					adjustedClose: null,
					availableAt,
					basis: 'raw',
					revision: String(index),
					adjustment: { kind: 'none', factor: 1 }
				}));
				return {
					instrument: instrument(id),
					bars,
					totalSessions: bars.length,
					lastObservedAt: availableAt,
					limited: false
				};
			}
		}
	});
	return {
		sql,
		prep,
		input,
		time,
		observations,
		schedule: new PrivateWatchlistSchedule(db, bucket, { preparation: prep, now: () => time.now })
	};
}

test('waits for indexed JP and TOPIX, then freezes and resumes one watchlist action at a time', async (t) => {
	const { sql, prep, input, time, observations, schedule } = setup(t);
	assert.equal(await schedule.ensure(session), null);
	sql
		.prepare(
			`INSERT INTO market_daily_scans VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?, NULL)`
		)
		.run(scanId, session, time.now - 500);
	assert.equal(await schedule.ensure(session), null);
	sql.prepare('INSERT INTO indexed_scans VALUES (?)').run(scanId);
	const job = await schedule.ensure(session);
	assert.equal(job?.id, scanId);
	const waiting = await schedule.advance(scanId);
	assert.equal(waiting?.reason, 'private_analysis_instrument_not_found');
	assert.equal(waiting?.preparationId, null);
	assert.deepEqual(await schedule.listReady(), []);
	assert.deepEqual(await schedule.ensure(session), waiting);
	input.topixReady = true;
	time.now = waiting!.availableAt;
	await Promise.all([schedule.advance(scanId), schedule.advance(scanId)]);
	const frozen = await schedule.latest();
	assert.equal(frozen?.status, 'preparing');
	assert.ok(frozen?.preparationId);
	assert.deepEqual(
		(await schedule.listReady()).map(({ id }) => id),
		[scanId]
	);
	assert.deepEqual(observations, [[topix, new Date(time.now).toISOString()]]);
	const cutoff = new Date(time.now).toISOString();
	sql.exec(
		`UPDATE market_watchlist SET enabled = 0 WHERE symbol = '11110'; INSERT INTO market_watchlist VALUES ('jquants','22220',1)`
	);
	input.failStock = true;
	assert.equal((await schedule.advance(scanId))?.reason, 'storage_unavailable');
	assert.deepEqual(await schedule.listReady(), []);
	const retry = await schedule.latest();
	time.now = retry!.availableAt + 1000;
	input.failStock = false;
	const prepared = await schedule.advance(scanId);
	assert.equal(prepared?.status, 'preparing');
	assert.deepEqual((await prep.readPrepared(frozen.preparationId))?.instrumentIds, [
		'jquants:11110'
	]);
	assert.deepEqual(observations, [
		[topix, cutoff],
		['jquants:11110', cutoff],
		['jquants:11110', cutoff]
	]);
	input.afterWrite = () => {
		input.afterWrite = null;
		time.now += 120_001;
	};
	const interrupted = await schedule.advance(scanId);
	assert.equal(interrupted?.status, 'preparing');
	const runKey = (await prep.get(frozen.preparationId))?.runKey;
	assert.ok(runKey);
	const queued = await schedule.advance(scanId);
	assert.equal(queued?.status, 'queued');
	assert.equal((await prep.get(frozen.preparationId))?.runKey, runKey);
	assert.deepEqual(await schedule.advance(scanId), queued);
	assert.deepEqual(await schedule.listReady(), []);
	assert.equal(sql.prepare('SELECT count(*) AS count FROM analysis_runs').get()?.count, 1);
});

test('scheduled preparation freezes the same canonical metadata for six requested stocks', async (t) => {
	const { sql, prep, input, time, schedule } = setup(t);
	input.topixReady = true;
	const add = sql.prepare(`INSERT INTO market_watchlist VALUES ('jquants',?,1)`);
	for (const code of ['22220', '33330', '44440', '55550', '66660']) add.run(code);
	sql
		.prepare(
			`INSERT INTO market_daily_scans VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?, NULL)`
		)
		.run(scanId, session, time.now - 500);
	sql.prepare('INSERT INTO indexed_scans VALUES (?)').run(scanId);
	await schedule.ensure(session);
	const frozen = await schedule.advance(scanId);
	assert.ok(frozen?.preparationId);
	assert.equal(await prep.readChunkPlan(frozen.preparationId), null);
	for (let index = 0; index < 6; index++) await schedule.advance(scanId);
	const plan = await prep.readChunkPlan(frozen.preparationId);
	assert.ok(plan);
	assert.equal(plan.version, 2);
	assert.equal(plan.stocks.length, 6);
	assert.equal(plan.inputCutoffAt, new Date(time.now).toISOString());
	assert.equal(plan.benchmark.observedAt, `${session}T08:42:00.000Z`);
	assert.equal((await prep.readInputRef(plan.benchmark)).input.benchmark_bars?.length, 301);
});

test('leaves an expired benchmark staging attempt unattached and recoverable', async (t) => {
	const { sql, prep, input, time, schedule } = setup(t);
	input.topixReady = true;
	sql
		.prepare(
			`INSERT INTO market_daily_scans VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?, NULL)`
		)
		.run(scanId, session, time.now - 500);
	sql.prepare('INSERT INTO indexed_scans VALUES (?)').run(scanId);
	await schedule.ensure(session);
	input.afterWrite = () => {
		input.afterWrite = null;
		time.now += 120_001;
	};
	assert.equal((await schedule.advance(scanId))?.preparationId, null);
	assert.equal(await prep.latest(), null);
	assert.deepEqual(
		(await schedule.listReady()).map(({ id }) => id),
		[scanId]
	);
	assert.equal((await schedule.advance(scanId))?.status, 'preparing');
	assert.equal(
		sql.prepare('SELECT count(*) AS count FROM private_watchlist_preparations').get()?.count,
		1
	);
});

test('waits for a valid roster and refuses to attach a snapshot if membership changes during R2 staging', async (t) => {
	const { sql, prep, input, time, schedule } = setup(t);
	input.topixReady = true;
	sql.exec('DELETE FROM market_watchlist');
	sql
		.prepare(
			`INSERT INTO market_daily_scans VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?, NULL)`
		)
		.run(scanId, session, time.now - 500);
	sql.prepare('INSERT INTO indexed_scans VALUES (?)').run(scanId);
	await schedule.ensure(session);
	const waiting = await schedule.advance(scanId);
	assert.equal(waiting?.status, 'waiting');
	assert.equal(waiting?.reason, 'watchlist_empty');
	assert.equal(await prep.latest(), null);
	time.now = waiting!.availableAt;
	sql.exec(`INSERT INTO market_watchlist VALUES ('jquants','11110',1)`);
	input.afterWrite = () => {
		input.afterWrite = null;
		sql.exec(
			`DELETE FROM market_watchlist; INSERT INTO market_watchlist VALUES ('jquants','22220',1)`
		);
	};
	const changed = await schedule.advance(scanId);
	assert.equal(changed?.status, 'waiting');
	assert.equal(changed?.preparationId, null);
	assert.equal(await prep.latest(), null);
	const frozen = await schedule.advance(scanId);
	assert.equal(frozen?.status, 'preparing');
	assert.ok(frozen?.preparationId);
	assert.deepEqual((await prep.get(frozen.preparationId))?.instrumentIds, ['jquants:22220']);
});

test('stops a scheduled preparation when an attached run is removed before the job settles', async (t) => {
	const { sql, prep, input, time, schedule } = setup(t);
	input.topixReady = true;
	sql
		.prepare(
			`INSERT INTO market_daily_scans VALUES (?, 'live', 'jquants', 'JP', ?, 'complete', ?, NULL)`
		)
		.run(scanId, session, time.now - 500);
	sql.prepare('INSERT INTO indexed_scans VALUES (?)').run(scanId);
	await schedule.ensure(session);
	const frozen = await schedule.advance(scanId);
	assert.ok(frozen?.preparationId);
	await schedule.advance(scanId);
	assert.equal((await prep.getProgress(frozen.preparationId))?.status, 'ready');

	input.afterWrite = () => {
		input.afterWrite = null;
		time.now += 120_001;
	};
	assert.equal((await schedule.advance(scanId))?.status, 'preparing');
	const runKey = await prep.getAttachedRunKey(frozen.preparationId);
	assert.ok(runKey);

	// Simulate an offline failure and the already-confirmed owner detach before the scheduler resumes.
	const detachedAt = new Date(time.now).toISOString();
	sql
		.prepare(
			"UPDATE analysis_runs SET status = 'failed', attempts = 1, finished_at = ? WHERE run_key = ?"
		)
		.run(detachedAt, runKey);
	sql
		.prepare(
			`
		INSERT INTO private_analysis_retention_tombstones (
			run_key, scope, market, session_date, run_sequence, run_status, attempts,
			finished_at, preview_hash, covered, state, requested_at
		)
		SELECT run_key, scope, market, session_date, sequence, status, attempts, finished_at,
			?1, 1, 'pending', ?2 FROM analysis_runs WHERE run_key = ?3
	`
		)
		.run('b'.repeat(64), detachedAt, runKey);
	sql.prepare('DELETE FROM analysis_runs WHERE run_key = ?').run(runKey);
	assert.equal(await prep.getAttachedRunKey(frozen.preparationId), null);

	const blocked = await schedule.advance(scanId);
	assert.equal(blocked?.status, 'blocked');
	assert.equal(blocked.reason, 'private_run_purged');
	time.now += 31 * 60_000;
	assert.deepEqual(await schedule.advance(scanId), blocked);
	assert.deepEqual(await schedule.listReady(), []);
	assert.equal(sql.prepare('SELECT count(*) AS count FROM analysis_runs').get()?.count, 0);
});
