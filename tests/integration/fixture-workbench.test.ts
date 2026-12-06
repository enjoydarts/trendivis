import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';

type Store = Awaited<ReturnType<typeof openStore>>;
let store: Store;

async function openStore() {
	const { createWorkbench, isFixtureRequest } =
		await import('../../apps/web/src/lib/server/workbench.ts');
	const { Miniflare } = await import('miniflare');
	const runtime = new Miniflare({
		modules: true,
		script: 'export default { fetch() { return new Response(null); } }',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	const db = await runtime.getD1Database('DB');
	const bucket = await runtime.getR2Bucket('HISTORY');
	const migration = await readFile(
		new URL('../../migrations/001_fixture.sql', import.meta.url),
		'utf8'
	);
	await db.batch(
		migration
			.split(';')
			.filter((sql) => sql.trim())
			.map((sql) => db.prepare(sql))
	);
	return { runtime, db, bucket, workbench: createWorkbench(db, bucket), isFixtureRequest };
}

before(async () => {
	store = await openStore();
});
after(async () => {
	await store?.runtime.dispose();
});

test('only explicitly enabled loopback requests can use the fixture workbench', () => {
	assert.equal(store.isFixtureRequest(new URL('http://127.0.0.1:5173/'), 'enabled'), true);
	assert.equal(store.isFixtureRequest(new URL('http://[::1]:5173/'), 'enabled'), true);
	assert.equal(store.isFixtureRequest(new URL('https://trendivis.example/'), 'enabled'), false);
	assert.equal(store.isFixtureRequest(new URL('http://localhost:5173/'), undefined), false);
	assert.equal(
		store.isFixtureRequest(new URL('http://localhost:5173/'), 'enabled', '192.0.2.10'),
		false
	);
	assert.equal(
		store.isFixtureRequest(new URL('http://localhost:5173/'), 'enabled', '::ffff:127.0.0.1'),
		true
	);
});

test('concurrent runs produce one run and signal per stable fixture key', async () => {
	const [first, second] = await Promise.all([
		store.workbench.scan('US', 'integration-us-first'),
		store.workbench.scan('US', 'integration-us-second')
	]);
	assert.deepEqual(first, second);
	const runs = await store.db.prepare('SELECT id FROM runs WHERE market = ?').bind('US').all();
	assert.equal(runs.results.length, 1);
	const count = await store.db
		.prepare('SELECT count(*) FROM signals WHERE run_id = ?')
		.bind(first.id)
		.first<number>('count(*)');
	assert.equal(count, first.signalCount);
	assert.ok(first.signalCount > 0, 'fixture must produce visible signals');
});

test('idempotency key conflicts across fixture markets', async () => {
	const original = await store.workbench.scan('US', 'integration-conflict');
	assert.deepEqual(await store.workbench.scan('US', 'integration-conflict'), original);
	await assert.rejects(store.workbench.scan('JP', 'integration-conflict'), {
		name: 'IdempotencyConflict'
	});
});

test('JP ingestion persists all paginated instruments, checksummed history and evaluated outcomes', async () => {
	const run = await store.workbench.scan('JP');
	const histories = await store.db
		.prepare(
			'SELECT sha256, object_key FROM manifests JOIN instruments ON instruments.id = manifests.instrument_id WHERE market = ?'
		)
		.bind('JP')
		.all<{ sha256: string; object_key: string }>();
	assert.ok(histories.results.length >= 2);
	assert.ok(
		run.pageCount > run.sessionCount,
		'fixture exercises more than one page per JP session'
	);
	for (const manifest of histories.results) {
		const object = await store.bucket.get(manifest.object_key);
		assert.ok(object);
		const digest = await crypto.subtle.digest('SHA-256', await object.arrayBuffer());
		assert.equal(Buffer.from(digest).toString('hex'), manifest.sha256);
	}

	const { signals } = await store.workbench.signalList(new URLSearchParams({ market: 'JP' }));
	assert.equal(signals.length, Math.min(run.signalCount, 100));
	assert.ok(signals.length > 0);
	const detail = await store.workbench.signal(signals[0].id);
	assert.ok(detail);
	assert.ok(detail.daily.length > 0);
	assert.ok(detail.weekly.length > 0);
	const count = await store.db
		.prepare('SELECT count(*) FROM outcomes WHERE signal_id = ?')
		.bind(signals[0].id)
		.first<number>('count(*)');
	assert.equal(count, 4);
});

test('dashboard reports fixture breadth and latest signal totals within the selected market', async () => {
	const dashboard = await store.workbench.dashboard('JP');
	assert.deepEqual(
		dashboard.markets.map(({ market }) => market),
		['JP']
	);
	const status = dashboard.markets[0];
	assert.equal(status.monitored, 5);
	assert.equal(status.succeeded, 4);
	assert.equal(status.stale, 1);
	assert.equal(status.bullish + status.bearish + status.unchanged, status.succeeded);
	assert.ok(dashboard.signals.every(({ instrument }) => instrument.market === 'JP'));
	assert.equal(
		new Set(dashboard.signals.map(({ instrumentId }) => instrumentId)).size,
		dashboard.signals.length
	);
	assert.equal(dashboard.strongCount, dashboard.signals.filter(({ strong }) => strong).length);
});

test('US outcomes include the synthetic index benchmark where entry and exit bars exist', async () => {
	const run = await store.workbench.scan('US');
	const { signals } = await store.workbench.signalList(
		new URLSearchParams({ market: 'US', sort: 'newest' })
	);
	const detail = await store.workbench.signal(signals[0].id);
	assert.ok(detail);
	const oneDay = detail.outcomes.find(({ horizon }) => horizon === 1);
	assert.equal(oneDay?.status, 'complete');
	assert.equal(typeof oneDay?.benchmarkPct, 'number');
	const backtest = await store.workbench.backtest(run.id);
	assert.ok(backtest && 'outcomeJobId' in backtest && typeof backtest.outcomeJobId === 'string');
	const job = await store.db
		.prepare("SELECT status FROM jobs WHERE id = ? AND run_id = ? AND kind = 'outcome'")
		.bind(backtest.outcomeJobId, run.id)
		.first<string>('status');
	assert.equal(job, 'complete');
});

test('a revised signal remains listed and reads the history revision of its run', async () => {
	const run = await store.workbench.scan('JP');
	const filters = new URLSearchParams({ market: 'JP' });
	const original = (await store.workbench.signalList(filters)).signals.find(
		({ instrument }) => instrument.market === 'JP'
	);
	assert.ok(original);
	const originalDetail = await store.workbench.signal(original.id);
	const outcome = originalDetail?.outcomes[0];
	assert.ok(outcome);
	const revised = {
		...original,
		id: `${original.id}:correction`,
		revision: 'synthetic-corrected-bar'
	};
	await store.db.batch([
		store.db
			.prepare(
				`
			INSERT INTO signals (id, run_id, instrument_id, session, direction, rule_version, revision, score, strong, data_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`
			)
			.bind(
				revised.id,
				run.id,
				revised.instrumentId,
				revised.session,
				revised.direction,
				revised.ruleVersion,
				revised.revision,
				revised.score,
				Number(revised.strong),
				JSON.stringify(revised)
			),
		store.db
			.prepare(
				`
			INSERT INTO outcomes (signal_id, horizon, revision, data_json) VALUES (?, ?, ?, ?)
		`
			)
			.bind(revised.id, outcome.horizon, run.revision, JSON.stringify(outcome))
	]);

	const { signals } = await store.workbench.signalList(filters);
	assert.ok(signals.some(({ id }) => id === revised.id));
	const detail = await store.workbench.signal(revised.id);
	assert.ok(detail?.daily.length);
	assert.equal(detail.signal.revision, 'synthetic-corrected-bar');
	assert.deepEqual(detail.outcomes, [outcome]);
});
