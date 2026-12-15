import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { JQuantsBackfillStore } from '../../apps/web/src/lib/server/market-jquants-backfill-store.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import worker from '../../apps/web/src/market-scan-worker.ts';

type WorkerEnv = Parameters<typeof worker.scheduled>[1];
type DailyMessage = { jobId: string };
type BackfillMessage = { runId: string };
type WorkMessage = DailyMessage | BackfillMessage;

const dailyName = 'trendivis-daily-scans-local';
const backfillName = 'trendivis-jquants-backfill-local';
const dailyCron = '0 16 * * *';
const backfillCron = '*/5 * * * *';
const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});

let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let scans: MarketDailyScanStore;
let plans: JQuantsBackfillStore;
let now: number;

before(async () => {
	db = await runtime.getD1Database('DB');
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
		await db.batch(
			statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement))
		);
	}
	scans = new MarketDailyScanStore(db, { now: () => Date.now() });
	plans = new JQuantsBackfillStore(db, { now: () => Date.now() });
	await new MarketWatchlistStore(db).add('jquants', '7203');
});

beforeEach(async () => {
	now = Date.parse('2026-12-07T16:00:00Z');
	mock.method(Date, 'now', () => now);
	await db.batch([
		db.prepare('DELETE FROM market_jquants_backfill_jobs'),
		db.prepare('DELETE FROM market_jquants_backfill_dates'),
		db.prepare('DELETE FROM market_jquants_backfill_runs'),
		db.prepare('DELETE FROM market_jquants_backfill_previews'),
		db.prepare('DELETE FROM market_daily_scans')
	]);
});

afterEach(() => mock.restoreAll());
after(() => runtime.dispose());

function fixtureQueues({
	dailyMode = 'disabled',
	backfillMode
}: { dailyMode?: string; backfillMode?: string } = {}) {
	const daily: DailyMessage[] = [];
	const backfill: BackfillMessage[] = [];
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	const response = { metadata: { metrics } };
	const queue = <T>(destination: T[]): Queue<T> => ({
		metrics: async () => metrics,
		async send(body) {
			destination.push(body);
			return response;
		},
		async sendBatch(batch) {
			for (const { body } of batch) destination.push(body);
			return response;
		}
	});
	const env: WorkerEnv = {
		DB: db,
		MARKET_SCAN_MODE: dailyMode,
		DAILY_SCANS: queue(daily),
		JQUANTS_BACKFILL: queue(backfill),
		...(backfillMode ? { MARKET_BACKFILL_MODE: backfillMode } : {})
	};
	return {
		daily,
		backfill,
		async schedule(cron: string) {
			await worker.scheduled({ scheduledTime: now, cron, noRetry() {} }, env);
		},
		async deliver(queue: string, ...bodies: WorkMessage[]) {
			const acknowledgements: WorkMessage[] = [];
			const retries: WorkMessage[] = [];
			await worker.queue(
				{
					queue,
					metadata: { metrics },
					messages: bodies.map((body) => ({
						id: crypto.randomUUID(),
						timestamp: new Date(now),
						attempts: 1,
						body,
						ack: () => {
							acknowledgements.push(body);
						},
						retry: () => {
							retries.push(body);
						}
					})),
					ackAll: () => {
						acknowledgements.push(...bodies);
					},
					retryAll: () => {
						retries.push(...bodies);
					}
				},
				env
			);
			return { acknowledgements, retries };
		}
	};
}

async function plan(mode: 'fixture' | 'live' = 'fixture') {
	const preview = await plans.preview({ from: '2026-12-02', to: '2026-12-03', mode });
	return plans.commit(preview.previewId, mode);
}

test('default-disabled, paused and wrong-mode historical deliveries have no side effects', async () => {
	const run = await plan();
	await plans.resume(run.runId);
	const message = { runId: run.runId };
	const disabled = fixtureQueues();
	await disabled.schedule(backfillCron);
	assert.deepEqual(disabled.backfill, []);
	assert.deepEqual(await disabled.deliver(backfillName, message), {
		acknowledgements: [message],
		retries: []
	});
	assert.equal((await plans.get(run.runId))?.cursor, 0);
	assert.ok((await plans.listDates(run.runId)).every(({ scanId }) => scanId === null));

	await plans.pause(run.runId);
	const enabled = fixtureQueues({ backfillMode: 'fixture' });
	await enabled.schedule(backfillCron);
	assert.deepEqual(enabled.backfill, []);
	assert.deepEqual(await enabled.deliver(backfillName, message), {
		acknowledgements: [message],
		retries: []
	});
	assert.ok((await plans.listDates(run.runId)).every(({ scanId }) => scanId === null));

	const live = await plan('live');
	await plans.resume(live.runId);
	const foreignMessage = { runId: live.runId };
	assert.deepEqual(await enabled.deliver(backfillName, foreignMessage), {
		acknowledgements: [foreignMessage],
		retries: []
	});
	assert.ok((await plans.listDates(live.runId)).every(({ scanId }) => scanId === null));
});

test('uses only the historical queue to finish a dated cursor and duplicate deliveries are idempotent', async () => {
	const run = await plan();
	const message = { runId: run.runId };
	await plans.resume(run.runId);

	const queued = fixtureQueues({ backfillMode: 'fixture' });
	await queued.schedule(dailyCron);
	assert.deepEqual(queued.backfill, []);
	await queued.schedule(backfillCron);
	assert.deepEqual(queued.backfill, [message]);
	assert.deepEqual(await queued.deliver(dailyName, message), {
		acknowledgements: [message],
		retries: []
	});
	assert.ok((await plans.listDates(run.runId)).every(({ scanId }) => scanId === null));

	await queued.deliver(backfillName, message);
	const [first] = await plans.listDates(run.runId);
	assert.ok(first.scanId && first.backfillOwned);
	const pages = await scans.listSymbols(first.scanId);

	const daily = fixtureQueues({ dailyMode: 'fixture', backfillMode: 'fixture' });
	await daily.schedule(dailyCron);
	assert.ok(!daily.daily.some(({ jobId }) => jobId === first.scanId));
	assert.deepEqual(await daily.deliver(dailyName, { jobId: first.scanId }), {
		acknowledgements: [{ jobId: first.scanId }],
		retries: []
	});
	assert.deepEqual(await scans.listSymbols(first.scanId), pages);

	for (let count = 0; count < 15; count++) {
		if ((await plans.get(run.runId))?.status === 'complete') break;
		now += 5 * 60_000;
		await queued.deliver(backfillName, message, message);
	}
	const complete = await plans.get(run.runId);
	assert.equal(complete?.status, 'complete');
	assert.equal(complete.cursor, 2);
	assert.equal(complete.completedCount, 2);
	const dates = await plans.listDates(run.runId);
	assert.equal(dates[0].scanId, first.scanId);
	assert.ok(dates.every(({ status, backfillOwned }) => status === 'complete' && backfillOwned));
	assert.notEqual(dates[0].scanId, dates[1].scanId);
	assert.deepEqual(await queued.deliver(backfillName, message), {
		acknowledgements: [message],
		retries: []
	});
	assert.deepEqual(await plans.get(run.runId), complete);
	assert.deepEqual(await plans.listDates(run.runId), dates);
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM market_import_jobs').first('n'), 0);
});

test('a still-active JP daily scan preempts the historical cursor until the daily job finishes', async () => {
	const run = await plan();
	await plans.resume(run.runId);
	const queued = fixtureQueues({ dailyMode: 'fixture', backfillMode: 'fixture' });
	await queued.schedule(dailyCron);
	assert.equal(queued.daily.length, 1);
	const [daily] = queued.daily;
	const untouched = await scans.listSymbols(daily.jobId);
	assert.deepEqual(await queued.deliver(backfillName, daily), {
		acknowledgements: [daily],
		retries: []
	});
	assert.deepEqual(await scans.listSymbols(daily.jobId), untouched);
	assert.ok(await scans.claim(daily.jobId, 'fixture'));

	await queued.deliver(backfillName, { runId: run.runId });
	assert.equal((await plans.get(run.runId))?.waitReason, 'daily_priority');
	assert.ok((await plans.listDates(run.runId)).every(({ scanId }) => scanId === null));

	now += 5 * 60_000;
	for (let retry = 0; retry < 4; retry++) {
		if ((await scans.get(daily.jobId))?.status === 'complete') break;
		await queued.deliver(dailyName, daily);
	}
	assert.equal((await scans.get(daily.jobId))?.status, 'complete');

	now += 5 * 60_000;
	await queued.deliver(backfillName, { runId: run.runId });
	assert.ok((await plans.listDates(run.runId))[0].backfillOwned);
	assert.notEqual((await plans.listDates(run.runId))[0].scanId, daily.jobId);
});
