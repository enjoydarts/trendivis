// Exercise actual store methods against isolated local D1/R2 bindings. No remote requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { TextEncoder } from 'node:util';
import { log } from 'node:console';
import { Miniflare } from 'miniflare';

const baseline = '34d0cb2';
const root = new URL('../', import.meta.url);
const location = 'apps/web/src/lib/server/insights/';
const directory = await mkdtemp(join(tmpdir(), 'trendivis-us-benchmark-'));
const now = Date.parse('2026-12-16T13:00:00Z');
const roster = Array.from({ length: 10000 }, (_, i) => {
	const symbol = 'S' + String(i).padStart(5, '0');
	return {
		symbol,
		name: symbol,
		venue: i % 2 ? 'Nasdaq' : 'NYSE',
		identity: symbol,
		securityId: symbol
	};
});

async function storeModule(file, current) {
	if (current) return import(new URL(location + file, root).href);
	const source = execFileSync('git', ['show', baseline + ':' + location + file], {
		cwd: root,
		encoding: 'utf8'
	})
		.replaceAll('@trendivis/providers', new URL('packages/providers/src/index.ts', root).href)
		.replaceAll('./us-capture-storage.ts', new URL(location + 'us-capture-storage.ts', root).href);
	const path = join(directory, file);
	await writeFile(path, source);
	return import(pathToFileURL(path).href);
}

const counters = () => ({ calls: 0, reads: 0, writes: 0, sqlMs: 0 });
function meter(database) {
	const totals = counters(),
		operations = {},
		examples = new Map();
	function observe({ sql, values }, { meta }) {
		const operation = sql.includes('history_prices')
			? 'prices'
			: sql.includes('history_splits')
				? 'splits'
				: sql.includes("SET status='active'")
					? 'claim'
					: sql.includes('INSERT OR IGNORE INTO insights_us_universe_recent_batches')
						? 'register'
						: sql.includes('UPDATE insights_us_universe_jobs')
							? 'refresh'
							: sql.includes('UPDATE insights_us_universe_symbols')
								? 'complete'
								: 'progress';
		if (!examples.has(operation)) examples.set(operation, { sql, values });
		for (const stat of [totals, (operations[operation] ??= counters())]) {
			stat.calls++;
			stat.reads += meta.rows_read;
			stat.writes += meta.rows_written;
			stat.sqlMs += meta.timings?.sql_duration_ms ?? meta.duration;
		}
	}
	function prepare(sql, values = []) {
		const query = database.prepare(sql);
		const native = values.length ? query.bind(...values) : query;
		const statement = {
			sql,
			values,
			native,
			bind: (...args) => prepare(sql, args),
			async all() {
				const result = await native.all();
				observe(statement, result);
				return result;
			},
			async first() {
				return (await statement.all()).results[0] ?? null;
			}
		};
		return statement;
	}
	return {
		totals,
		operations,
		db: {
			prepare,
			async batch(statements) {
				const results = await database.batch(statements.map((s) => s.native));
				results.forEach((result, i) => observe(statements[i], result));
				return results;
			}
		},
		async explain() {
			const plans = {};
			for (const [name, { sql, values }] of examples) {
				const result = await database
					.prepare('EXPLAIN QUERY PLAN ' + sql)
					.bind(...values)
					.all();
				plans[name] = result.results.map((r) => r.detail);
			}
			return plans;
		}
	};
}

async function migrate(database, file) {
	const sql = await readFile(new URL('migrations/' + file + '.sql', root), 'utf8');
	const results = [];
	for (const query of sql
		.replace(/--[^\n]*/g, '')
		.split(';')
		.filter((s) => s.trim()))
		results.push((await database.prepare(query).run()).meta);
	return results;
}

async function stage(database, anchor) {
	await database
		.prepare('INSERT INTO insights_us_bulk_history_plans (anchor,created_at) VALUES (?,?)')
		.bind(anchor, now)
		.run();
	for (let i = 1; i <= 20; i++) {
		const date = '2026-11-' + String(i).padStart(2, '0');
		await database.batch([
			database
				.prepare("INSERT INTO insights_us_bulk_history_days VALUES(?,?,10000,100,0,'seed')")
				.bind(anchor, date),
			database
				.prepare(
					'INSERT INTO insights_us_bulk_history_prices(anchor,session_date,symbol,close,volume) SELECT ?,?,symbol,?,100 FROM insights_us_universe_symbols WHERE session_date=?'
				)
				.bind(anchor, date, i, anchor),
			database
				.prepare(
					'INSERT INTO insights_us_bulk_history_splits SELECT ?,?,symbol,0.5 FROM insights_us_universe_symbols WHERE session_date=? ORDER BY symbol LIMIT 100'
				)
				.bind(anchor, date, anchor)
		]);
	}
}

async function run(current) {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	try {
		const { UsUniverseStore } = await storeModule('us-universe-store.ts', current);
		const { UsBulkHistoryStore } = await storeModule('us-bulk-history-store.ts', current);
		const database = await runtime.getD1Database('DB'),
			bucket = await runtime.getR2Bucket('HISTORY');
		for (const file of [
			'065_insights_us_universe',
			'067_insights_us_history_index',
			'077_insights_us_etfs',
			'079_insights_us_universe_recent_batches',
			'081_us_bulk_history'
		])
			await migrate(database, file);
		const sessions = { backfill: '2026-12-14', daily: '2026-12-15', midpoint: '2026-12-16' };
		const setup = new UsUniverseStore(database, bucket);
		await setup.ensureJob(sessions.backfill, roster, 'cutoff', now);
		await database
			.prepare(
				"UPDATE insights_us_universe_symbols SET status='complete',has_data=1 WHERE session_date=? AND symbol<?"
			)
			.bind(sessions.backfill, roster.at(-80).symbol)
			.run();
		await stage(database, sessions.backfill);
		const report = {};
		if (current) report.migration = await migrate(database, '088_us_universe_claim_queue');
		const init = meter(database);
		await new UsUniverseStore(init.db, bucket).ensureJob(sessions.daily, roster, 'cutoff', now);
		report.initialize = init.totals;
		await setup.ensureJob(sessions.midpoint, roster, 'cutoff', now);
		await database
			.prepare(
				"UPDATE insights_us_universe_symbols SET status='complete',has_data=1 WHERE session_date=? AND symbol<?"
			)
			.bind(sessions.midpoint, roster[5000].symbol)
			.run();
		const outputs = [];
		for (const [mode, session] of Object.entries(sessions)) {
			const { db, operations, totals, explain } = meter(database);
			const store = new UsUniverseStore(db, bucket),
				history = new UsBulkHistoryStore(db);
			const wallMs = {};
			async function time(name, fn) {
				const start = performance.now();
				const value = await fn();
				wallMs[name] = (wallMs[name] ?? 0) + performance.now() - start;
				return value;
			}
			for (let batch = 0; batch < 10; batch++) {
				const items = [];
				for (let i = 0; i < 8; i++) {
					const token = 'lease-' + batch + '-' + i;
					const listing = await time('claim', () => store.claimNext(session, token, now));
					assert.ok(listing);
					outputs.push(listing.symbol);
					if (mode === 'backfill')
						outputs.push(await time('history', () => history.readSymbol(session, listing.symbol)));
					items.push({
						listing,
						token,
						recentRows: { bars: [], splits: [], high52Week: null },
						rawBytes: new TextEncoder().encode('{}'),
						hasData: true
					});
				}
				assert.equal(
					await time('completeWithR2', () => store.completeBatch(session, items, now)),
					true
				);
				const job = await time('progress', () => store.getJob(session));
				assert.equal(
					job.completeCount,
					{ daily: 0, midpoint: 5000, backfill: 9920 }[mode] + 8 * (batch + 1)
				);
				outputs.push(job);
			}
			report[mode] = { totals, operations, wallMs, plans: await explain() };
		}
		return { report, outputs };
	} finally {
		await runtime.dispose();
	}
}

try {
	const before = await run(false);
	const after = await run(true);
	assert.deepEqual(after.outputs, before.outputs);
	assert.ok(
		after.report.backfill.operations.prices.reads <=
			before.report.backfill.operations.prices.reads / 100
	);
	for (const mode of ['daily', 'midpoint', 'backfill']) {
		const old = before.report[mode];
		const current = after.report[mode];
		assert.ok(current.operations.complete.reads <= old.operations.complete.reads / 100, mode);
		assert.ok(current.totals.reads <= old.totals.reads / 100, mode);
	}
	log(JSON.stringify({ baseline, before: before.report, after: after.report }, null, 2));
} finally {
	await rm(directory, { recursive: true, force: true });
}
