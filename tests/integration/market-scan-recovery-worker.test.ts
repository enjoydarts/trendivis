import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Miniflare } from 'miniflare';
import { MarketDailyRecoveryStore } from '../../apps/web/src/lib/server/market-daily-recovery.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import worker from '../../apps/web/src/market-scan-worker.ts';

const dailyQueue = 'trendivis-daily-scans-local';
const deadLetterQueue = 'trendivis-daily-scans-dlq-local';
const queueMetrics = { backlogCount: 0, backlogBytes: 0 };

type ScanEnv = Parameters<typeof worker.queue>[1];
type ScanBatch = Parameters<typeof worker.queue>[0];
type DailyMessage = { jobId: string; generation?: number };

const runtime = new Miniflare({
	modules: true,
	script: 'export default {}',
	d1Databases: ['DB']
});
let db: ScanEnv['DB'];
let scans: MarketDailyScanStore;
let recovery: MarketDailyRecoveryStore;

async function migrate(database: ScanEnv['DB']) {
	for (const name of [
		'010_market_import',
		'011_market_budgets',
		'012_market_watchlist',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'017_market_budget_policy',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'041_market_capture_witnesses',
		'059_market_jquants_backfill',
		'061_market_daily_recovery',
		'068_exchange_calendar_years'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		const statements = name.startsWith('041') ? sql.trim().split(/\n\s*\n/) : sql.split(';');
		await database.batch(
			statements
				.filter((statement) => statement.trim())
				.map((statement) => database.prepare(statement))
		);
	}
}

before(async () => {
	db = await runtime.getD1Database('DB');
	await migrate(db);
	scans = new MarketDailyScanStore(db);
	recovery = new MarketDailyRecoveryStore(db);
	await new MarketWatchlistStore(db).add('eodhd', 'AAPL');
});

beforeEach(async () => {
	await db.prepare('DELETE FROM market_daily_scans').run();
});

after(() => runtime.dispose());

function fixtureQueue(mode = 'fixture') {
	const sent: DailyMessage[] = [];
	const response = { metadata: { metrics: queueMetrics } };
	const env: ScanEnv = {
		DB: db,
		MARKET_SCAN_MODE: mode,
		DAILY_SCANS: {
			metrics: async () => queueMetrics,
			async send(body) {
				sent.push(body);
				return response;
			},
			async sendBatch(messages) {
				for (const { body } of messages) sent.push(body);
				return response;
			}
		}
	};
	async function deliverWithAttempts(queue: string, attempts: number, ...bodies: unknown[]) {
		const acknowledged: unknown[] = [];
		const retried: { body: unknown; delaySeconds?: number }[] = [];
		await worker.queue(
			{
				queue,
				metadata: { metrics: queueMetrics },
				messages: bodies.map((body) => ({
					id: crypto.randomUUID(),
					timestamp: new Date(),
					attempts,
					body: body as ScanBatch['messages'][number]['body'],
					ack: () => acknowledged.push(body),
					retry: (options) => retried.push({ body, delaySeconds: options?.delaySeconds })
				})),
				ackAll: () => acknowledged.push(...bodies),
				retryAll: (options) => {
					for (const body of bodies) retried.push({ body, delaySeconds: options?.delaySeconds });
				}
			},
			env
		);
		return { acknowledged, retried };
	}
	async function deliver(queue: string, ...bodies: unknown[]) {
		const result = await deliverWithAttempts(queue, 1, ...bodies);
		assert.deepEqual(result, { acknowledged: bodies, retried: [] });
	}
	async function dispatchReady() {
		await worker.scheduled({ cron: '*/10 * * * *', scheduledTime: Date.now(), noRetry() {} }, env);
	}
	return { sent, deliver, deliverWithAttempts, dispatchReady };
}

function ensureScan(sessionDate: string, mode: 'fixture' | 'live' = 'fixture') {
	return scans.ensure({ mode, provider: 'eodhd', exchange: 'US', sessionDate });
}

test('a daily delivery on an unrelated queue cannot advance a scan', async () => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-01');

	await queue.deliver('an-unrelated-queue', { jobId: job.id });

	assert.equal((await scans.get(job.id))?.status, 'queued');
	assert.equal((await scans.listSymbols(job.id))[0]?.pages, 0);
	assert.deepEqual(await failures(job.id), []);
});

async function failures(jobId: string) {
	return (await recovery.list()).filter((record) => record.jobId === jobId);
}

test('only the daily DLQ quarantines a valid current daily envelope once', async () => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-02');
	const legacy = { jobId: job.id };
	await queue.deliver('an-unrelated-queue', legacy);
	await queue.deliver('trendivis-jquants-backfill-local', legacy);
	await queue.deliver('trendivis-topix-backfill-local', legacy);
	await queue.deliver(deadLetterQueue, { runId: job.id });
	await queue.deliver(deadLetterQueue, { jobId: job.id, generation: -1 });
	await queue.deliver(deadLetterQueue, { jobId: job.id, generation: 1 });
	await queue.deliver(deadLetterQueue, { jobId: 'malformed', generation: 0 }, null, []);
	assert.deepEqual(await failures(job.id), []);

	await queue.deliver(deadLetterQueue, legacy);
	const original = await failures(job.id);
	assert.equal(original.length, 1);
	assert.partialDeepStrictEqual(original[0], { generation: 0, kind: 'delivery', state: 'ready' });
	await queue.deliver(deadLetterQueue, { jobId: job.id, generation: 0 }, legacy);
	assert.deepEqual(await failures(job.id), original);
	assert.equal((await scans.listSymbols(job.id))[0]?.pages, 0);

	await queue.deliver(dailyQueue, legacy, { jobId: job.id, generation: 0 });
	await queue.dispatchReady();
	assert.equal(
		queue.sent.some((message) => message.jobId === job.id),
		false
	);
	assert.equal((await scans.get(job.id))?.status, 'queued');
});

test('a DLQ record preserves a valid lease and the lease can still complete the job', async () => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-03');
	const lease = await scans.claim(job.id, 'fixture');
	assert.ok(lease);
	const [step] = await scans.listSymbols(job.id);
	await queue.deliver(deadLetterQueue, { jobId: job.id, generation: 0 });
	assert.partialDeepStrictEqual((await failures(job.id))[0], {
		state: 'waiting',
		kind: 'delivery'
	});
	assert.equal(await recovery.replay({ jobId: job.id, generation: 0 }, { mode: 'fixture' }), null);
	await queue.deliver(dailyQueue, { jobId: job.id, generation: 0 });
	assert.deepEqual(await scans.get(job.id), lease.job);

	assert.equal((await scans.checkpoint(job.id, lease.leaseToken, step, null))?.status, 'complete');
	assert.partialDeepStrictEqual((await failures(job.id))[0], {
		state: 'complete',
		kind: 'delivery'
	});
});

test('Cron sends a committed replay that still needs publishing and old deliveries cannot advance it', async () => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-04');
	const legacy = { jobId: job.id };
	await queue.deliver(deadLetterQueue, legacy);
	const replay = await recovery.replay({ jobId: job.id, generation: 0 }, { mode: 'fixture' });
	const resumed = { jobId: job.id, generation: 1 };
	assert.deepEqual(replay, resumed);

	// Drop the initial publish to model a Queue failure after the replay transaction committed.
	await queue.deliver(dailyQueue, legacy, { jobId: job.id, generation: 2 });
	await queue.deliver(deadLetterQueue, legacy);
	assert.equal((await scans.listSymbols(job.id))[0]?.pages, 0);
	assert.partialDeepStrictEqual((await failures(job.id))[0], { generation: 0, state: 'replayed' });

	await queue.dispatchReady();
	assert.deepEqual(
		queue.sent.filter(({ jobId }) => jobId === job.id),
		[resumed]
	);
	await queue.deliver(dailyQueue, resumed);
	assert.equal((await scans.get(job.id))?.status, 'complete');
	assert.equal((await scans.listSymbols(job.id))[0]?.pages, 1);

	await queue.deliver(deadLetterQueue, resumed);
	assert.equal((await failures(job.id)).length, 1);
});

test('an unavailable scan acknowledges ordinary redelivery without consuming Cloudflare retries', async () => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-07');
	const lease = await scans.claim(job.id, 'fixture');
	assert.ok(lease);
	const [step] = await scans.listSymbols(job.id);
	assert.equal(
		(await scans.fail(job.id, lease.leaseToken, step, 'rate_limited', { retryable: true }))?.status,
		'retry'
	);

	await queue.deliver(dailyQueue, { jobId: job.id, generation: 0 });
	assert.equal((await scans.get(job.id))?.status, 'retry');
	assert.equal((await scans.listSymbols(job.id))[0]?.attempts, 1);
	assert.deepEqual(await failures(job.id), []);
});

test('a broker redelivery waits for the lease of an interrupted Worker to expire', async (t) => {
	const queue = fixtureQueue();
	const job = await ensureScan('2026-12-08');
	const body = { jobId: job.id, generation: 0 };
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const lease = await new MarketDailyScanStore(db, { leaseMs: 60_000 }).claim(job.id, 'fixture');
	assert.ok(lease);

	await queue.deliver(dailyQueue, body);
	assert.deepEqual(await queue.deliverWithAttempts(dailyQueue, 2, body), {
		acknowledged: [],
		retried: [{ body, delaySeconds: 60 }]
	});
	assert.equal((await scans.listSymbols(job.id))[0]?.pages, 0);

	now = lease.leaseExpiresAt;
	assert.deepEqual(await queue.deliverWithAttempts(dailyQueue, 3, body), {
		acknowledged: [body],
		retried: []
	});
	assert.equal((await scans.get(job.id))?.status, 'complete');
});

test('a terminal daily processing failure is recorded through the regular queue', async () => {
	const queue = fixtureQueue('eodhd');
	const job = await ensureScan('2026-12-08', 'live');
	await queue.deliver(dailyQueue, { jobId: job.id, generation: 0 });
	assert.equal((await scans.get(job.id))?.status, 'failed');
	assert.partialDeepStrictEqual((await scans.listSymbols(job.id))[0], {
		status: 'failed',
		errorCode: 'not_configured'
	});
	const recorded = await db
		.prepare('SELECT generation, kind FROM market_daily_scan_failures WHERE job_id = ?')
		.bind(job.id)
		.all();
	assert.deepEqual(recorded.results, [{ generation: 0, kind: 'processing' }]);
});

type QueueConsumer = {
	queue: string;
	max_batch_size: number;
	max_batch_timeout: number;
	max_retries: number;
	dead_letter_queue?: string;
};

test('Miniflare automatically dead-letters repeated failures after claiming a daily scan', async (t) => {
	const web = new URL('../../apps/web/', import.meta.url);
	const config = JSON.parse(await readFile(new URL('wrangler.market-scan.jsonc', web), 'utf8')) as {
		vars: Record<string, string>;
		queues: { consumers: QueueConsumer[] };
	};
	const source = config.queues.consumers.find(({ queue }) => queue === dailyQueue);
	const dlq = config.queues.consumers.find(({ queue }) => queue === deadLetterQueue);
	assert.ok(source && dlq);
	assert.equal(source.dead_letter_queue, dlq.queue);

	const bundleDir = await mkdtemp(join(tmpdir(), 'trendivis-market-worker-'));
	t.after(() => rm(bundleDir, { recursive: true, force: true }));
	await promisify(execFile)(
		fileURLToPath(new URL('node_modules/.bin/wrangler', web)),
		['deploy', '--config', 'wrangler.market-scan.jsonc', '--dry-run', '--outdir', bundleDir],
		{
			cwd: fileURLToPath(web),
			env: {
				...process.env,
				CLOUDFLARE_SEND_METRICS: 'false',
				WRANGLER_HIDE_BANNER: 'true',
				WRANGLER_LOG_PATH: join(bundleDir, 'wrangler.log')
			}
		}
	);

	const queuedRuntime = new Miniflare({
		modules: [
			{
				type: 'ESModule',
				path: 'harness.js',
				contents: `
					import worker from './market-scan-worker.js';
					const deliveries = [];
					export default {
						async fetch(request, env) {
							if (request.method === 'POST') {
								await env.DAILY_SCANS.send(await request.json());
							}
							return Response.json(deliveries);
						},
						async queue(batch, env) {
							const readyEnv = batch.queue === env.MARKET_SCAN_QUEUE_NAME
								? {
									...env,
									DB: {
										prepare(sql) {
											if (sql.includes('SELECT symbol, cursor, pages, attempts FROM market_daily_scan_symbols')) {
												throw new Error('Synthetic D1 interruption after claiming the scan');
											}
											return env.DB.prepare(sql);
										}
									}
								}
								: env;
							await worker.queue(batch, readyEnv);
							for (const message of batch.messages) {
								deliveries.push([batch.queue, message.attempts]);
							}
						}
					};
				`
			},
			{
				type: 'ESModule',
				path: 'market-scan-worker.js',
				contents: await readFile(join(bundleDir, 'market-scan-worker.js'), 'utf8')
			}
		],
		bindings: { ...config.vars, MARKET_SCAN_MODE: 'fixture' },
		d1Databases: ['DB'],
		queueProducers: { DAILY_SCANS: dailyQueue },
		queueConsumers: Object.fromEntries(
			[source, dlq].map((consumer) => [
				consumer.queue,
				{
					maxBatchSize: consumer.max_batch_size,
					maxBatchTimeout: consumer.max_batch_timeout,
					maxRetries: consumer.max_retries,
					deadLetterQueue: consumer.dead_letter_queue
				}
			])
		)
	});
	t.after(() => queuedRuntime.dispose());
	const queuedDb = await queuedRuntime.getD1Database('DB');
	await migrate(queuedDb);
	await new MarketWatchlistStore(queuedDb).add('eodhd', 'AAPL');
	const queuedScans = new MarketDailyScanStore(queuedDb);
	const job = await queuedScans.ensure({
		mode: 'fixture',
		provider: 'eodhd',
		exchange: 'US',
		sessionDate: '2026-12-09'
	});

	const url = 'http://localhost/';
	const publish = await queuedRuntime.dispatchFetch(url, {
		method: 'POST',
		body: JSON.stringify({ jobId: job.id, generation: 0 })
	});
	assert.equal(publish.status, 200);
	await publish.body?.cancel();
	const deadline = Date.now() + 5_000;
	let deliveries: [queue: string, attempt: number][];
	do {
		const response = await queuedRuntime.dispatchFetch(url);
		deliveries = (await response.json()) as typeof deliveries;
		if (deliveries.at(-1)?.[0] === deadLetterQueue) break;
		await delay(25);
	} while (Date.now() < deadline);

	assert.deepEqual(deliveries, [
		...Array.from({ length: source.max_retries + 1 }, (_, index) => [dailyQueue, index + 1]),
		[deadLetterQueue, 1]
	]);
	const queuedRecovery = new MarketDailyRecoveryStore(queuedDb);
	const recorded = await queuedRecovery.list({ mode: 'fixture' });
	assert.equal(recorded.length, 1);
	assert.partialDeepStrictEqual(recorded[0], {
		jobId: job.id,
		generation: 0,
		kind: 'delivery',
		state: 'ready'
	});
	assert.equal((await queuedScans.listSymbols(job.id))[0]?.pages, 0);
});
