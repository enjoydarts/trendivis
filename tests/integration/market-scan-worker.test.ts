import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { scheduledUsEquitiesDate } from '../../apps/web/src/lib/server/market-scan-schedule.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import worker from '../../apps/web/src/market-scan-worker.ts';

type ScanEnv = Parameters<typeof worker.scheduled>[1];
type ScanMessage = { jobId: string; generation?: number };

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketDailyScanStore;
let watchlist: MarketWatchlistStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'010_market_import.sql',
		'011_market_budgets.sql',
		'012_market_watchlist.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'017_market_budget_policy.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'041_market_capture_witnesses.sql',
		'059_market_jquants_backfill.sql',
		'061_market_daily_recovery.sql',
		'065_insights_us_universe.sql',
		'088_us_universe_claim_queue.sql',
		'068_exchange_calendar_years.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		const statements =
			migration === '041_market_capture_witnesses.sql'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';');
		await db.batch(
			statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement))
		);
	}
	store = new MarketDailyScanStore(db);
	watchlist = new MarketWatchlistStore(db);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_daily_scans'),
		db.prepare('DELETE FROM market_watchlist')
	]);
	await watchlist.add('jquants', '7203');
	await watchlist.add('eodhd', 'AAPL');
});

after(async () => runtime.dispose());

function fixtureQueue(mode = 'fixture') {
	const messages: ScanMessage[] = [];
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	const response = { metadata: { metrics } };
	const env: ScanEnv = {
		DB: db,
		MARKET_SCAN_MODE: mode,
		DAILY_SCANS: {
			metrics: async () => metrics,
			send: async (body) => {
				messages.push(body);
				return response;
			},
			sendBatch: async (batch) => {
				for (const { body } of batch) messages.push(body);
				return response;
			}
		}
	};
	async function schedule(instant: string) {
		await worker.scheduled(
			{ scheduledTime: Date.parse(instant), cron: '0 16 * * *', noRetry() {} },
			env
		);
	}
	async function recover(instant: string) {
		await worker.scheduled(
			{ scheduledTime: Date.parse(instant), cron: '*/10 * * * *', noRetry() {} },
			env
		);
	}
	async function scheduleJpClose(instant: string) {
		await worker.scheduled(
			{ scheduledTime: Date.parse(instant), cron: '0 8 * * *', noRetry() {} },
			env
		);
	}
	async function deliver(...bodies: ScanMessage[]) {
		const acknowledgements: ScanMessage[] = [];
		const retries: ScanMessage[] = [];
		await worker.queue(
			{
				queue: 'trendivis-daily-scans-local',
				metadata: { metrics },
				messages: bodies.map((body) => ({
					id: crypto.randomUUID(),
					timestamp: new Date(),
					attempts: 1,
					body,
					ack() {
						acknowledgements.push(body);
					},
					retry() {
						retries.push(body);
					}
				})),
				ackAll() {
					acknowledgements.push(...bodies);
				},
				retryAll() {
					retries.push(...bodies);
				}
			},
			env
		);
		return { acknowledgements, retries };
	}
	return { env, messages, schedule, recover, scheduleJpClose, deliver };
}

test('disabled mode handles both triggers without scheduling or acquiring scan work', async () => {
	const queue = fixtureQueue('disabled');
	await queue.schedule('2026-12-07T16:00:00Z');
	assert.deepEqual(await store.listRecent(), []);
	assert.deepEqual(queue.messages, []);

	const job = await store.ensure({
		mode: 'fixture',
		provider: 'jquants',
		exchange: 'JP',
		sessionDate: '2026-12-07'
	});
	const message = { jobId: job.id };
	assert.deepEqual(await queue.deliver(message), { acknowledgements: [message], retries: [] });
	assert.equal((await store.get(job.id))?.status, 'queued');
	assert.equal((await store.listSymbols(job.id))[0]?.pages, 0);
	assert.deepEqual(queue.messages, []);
});

test('cron schedules closed JP sessions and respects Thanksgiving and the US early close', async () => {
	const queue = fixtureQueue();
	const usSessions = async () =>
		(await store.listRecent({ mode: 'fixture' }))
			.filter(({ exchange }) => exchange === 'US')
			.map(({ sessionDate }) => sessionDate);
	const jpSessions = async () =>
		(await store.listRecent({ mode: 'fixture' }))
			.filter(({ exchange }) => exchange === 'JP')
			.map(({ sessionDate }) => sessionDate);

	// Thanksgiving is closed in the US while JP has a regular 15:30 JST close.
	await queue.schedule('2026-11-26T07:59:59Z');
	assert.deepEqual(await jpSessions(), ['2026-11-25']);
	assert.deepEqual(await usSessions(), ['2026-11-24']);
	await queue.schedule('2026-11-26T16:00:00Z');
	assert.deepEqual(await jpSessions(), ['2026-11-26', '2026-11-25']);
	assert.deepEqual(await usSessions(), ['2026-11-25', '2026-11-24']);

	// The 13:00 ET Friday close becomes eligible Saturday at 12:00 UTC.
	await queue.schedule('2026-11-28T11:59:59Z');
	assert.deepEqual(await usSessions(), ['2026-11-25', '2026-11-24']);
	await queue.schedule('2026-11-28T12:00:00Z');
	assert.deepEqual(await usSessions(), ['2026-11-27', '2026-11-25', '2026-11-24']);
	assert.deepEqual(await jpSessions(), ['2026-11-27', '2026-11-26', '2026-11-25']);
});

test('recovery cron creates only the newly eligible JP session after the post-close delay', async () => {
	const queue = fixtureQueue();
	const previous = await store.ensure({
		mode: 'fixture',
		provider: 'jquants',
		exchange: 'JP',
		sessionDate: '2026-12-07'
	});
	await db
		.prepare("UPDATE market_daily_scans SET status='complete' WHERE id=?")
		.bind(previous.id)
		.run();
	const sessions = async () =>
		(await store.listRecent({ mode: 'fixture' })).map(({ exchange, sessionDate }) => [
			exchange,
			sessionDate
		]);

	await queue.recover('2026-12-08T07:59:59Z');
	assert.deepEqual(await sessions(), [['JP', '2026-12-07']]);
	assert.deepEqual(queue.messages, []);

	await queue.recover('2026-12-08T08:00:00Z');
	assert.deepEqual(await sessions(), [
		['JP', '2026-12-08'],
		['JP', '2026-12-07']
	]);
	assert.equal(queue.messages.length, 1);
	assert.equal(
		(await store.get((queue.messages as unknown as ScanMessage[])[0]!.jobId))?.provider,
		'jquants'
	);

	await queue.recover('2026-12-08T08:10:00Z');
	assert.deepEqual(await sessions(), [
		['JP', '2026-12-08'],
		['JP', '2026-12-07']
	]);
	assert.equal(queue.messages.length, 2);
	assert.equal(
		(queue.messages as unknown as ScanMessage[])[0]!.jobId,
		(queue.messages as unknown as ScanMessage[])[1]!.jobId
	);

	const usOnly = fixtureQueue('eodhd');
	await usOnly.recover('2026-12-08T08:10:00Z');
	assert.deepEqual(await usOnly.messages, []);
	assert.deepEqual(await store.listRecent({ mode: 'live' }), []);
});

test('dedicated JP close cron plans and dispatches JP jobs without running the general recovery path', async () => {
	const queue = fixtureQueue();
	await queue.scheduleJpClose('2026-12-08T08:00:00Z');
	assert.deepEqual(
		(await store.listRecent({ mode: 'fixture' })).map(({ exchange, sessionDate }) => [
			exchange,
			sessionDate
		]),
		[['JP', '2026-12-08']]
	);
	assert.equal(queue.messages.length, 1);

	const usOnly = fixtureQueue('eodhd');
	await usOnly.scheduleJpClose('2026-12-08T08:00:00Z');
	assert.deepEqual(usOnly.messages, []);
	assert.deepEqual(await store.listRecent({ mode: 'live' }), []);
});

test('fixture delivery advances two JP pages and duplicate job IDs leave completed jobs unchanged', async () => {
	const queue = fixtureQueue();
	const cron = '2026-12-08T16:00:00Z';
	await queue.schedule(cron);
	const jobs = await store.listRecent({ mode: 'fixture' });
	assert.equal(jobs.length, 2);
	const jp = jobs.find(({ exchange }) => exchange === 'JP');
	const us = jobs.find(({ exchange }) => exchange === 'US');
	assert.ok(jp && us);
	const jpMessage = { jobId: jp.id, generation: 0 };
	const usMessage = { jobId: us.id, generation: 0 };
	assert.deepEqual(queue.messages.toSorted(byJobId), [jpMessage, usMessage].toSorted(byJobId));

	const original = queue.messages.splice(0);
	await queue.schedule(cron);
	assert.deepEqual(queue.messages.toSorted(byJobId), original.toSorted(byJobId));
	queue.messages.length = 0;

	assert.deepEqual(await queue.deliver(jpMessage, usMessage), {
		acknowledgements: [jpMessage, usMessage],
		retries: []
	});
	assert.deepEqual(queue.messages, [jpMessage]);
	assert.deepEqual(await store.listSymbols(jp.id), [
		{
			symbol: '72030',
			cursor: 'fixture-page-2',
			pages: 1,
			attempts: 0,
			status: 'pending',
			errorCode: null
		}
	]);
	assert.equal((await store.get(us.id))?.status, 'complete');

	const followUp = queue.messages.splice(0);
	assert.deepEqual(await queue.deliver(...followUp, jpMessage, usMessage), {
		acknowledgements: [jpMessage, jpMessage, usMessage],
		retries: []
	});
	assert.equal((await store.get(jp.id))?.status, 'complete');
	assert.deepEqual(await store.listSymbols(jp.id), [
		{ symbol: '72030', cursor: null, pages: 2, attempts: 0, status: 'complete', errorCode: null }
	]);
	assert.equal((await store.listSymbols(us.id))[0]?.pages, 1);
	await queue.schedule(cron);
	assert.deepEqual(queue.messages, []);
	assert.equal((await store.listRecent()).length, 2);
	assert.deepEqual(await store.listRecent({ mode: 'live' }), []);
	const priceWrites = await db
		.prepare(
			`SELECT (SELECT COUNT(*) FROM market_instruments) +
		        (SELECT COUNT(*) FROM market_import_jobs) +
		        (SELECT COUNT(*) FROM market_bar_revisions) +
		        (SELECT COUNT(*) FROM market_bar_observations) AS count`
		)
		.first<number>('count');
	assert.equal(priceWrites, 0);
});

test('queues US bulk and its S&P 500 benchmark 30 minutes after the close', async () => {
	const queue = fixtureQueue('live');
	const equities: string[] = [];
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	const env: ScanEnv = {
		...queue.env,
		INSIGHTS_MODE: 'private',
		INSIGHTS_EODHD_MODE: 'bulk',
		HISTORY: {} as R2Bucket,
		US_INSIGHTS: {
			metrics: async () => metrics,
			send: async ({ session }) => {
				equities.push(session);
				return { metadata: { metrics } };
			},
			sendBatch: async () => ({ metadata: { metrics } })
		}
	};
	const poll = (time: string) =>
		worker.scheduled({ scheduledTime: Date.parse(time), cron: '5 16 * * *', noRetry() {} }, env);
	await poll('2026-12-14T21:29:59Z');
	assert.ok(!(await store.listRecent()).some(({ sessionDate }) => sessionDate === '2026-12-14'));
	await poll('2026-12-14T21:30:00Z');
	assert.deepEqual(equities, ['2026-12-11', '2026-12-14']);
	const earlyIndexJob = (await store.listRecent()).find(
		({ sessionDate }) => sessionDate === '2026-12-14'
	);
	assert.ok(earlyIndexJob);
	assert.ok(
		(await store.listSymbols(earlyIndexJob.id)).some(({ symbol }) => symbol === 'GSPC.INDX')
	);
	await poll('2026-12-15T15:00:00Z');
	const indexJob = (await store.listRecent()).find(
		({ sessionDate }) => sessionDate === '2026-12-14'
	);
	assert.ok(indexJob);
	assert.ok((await store.listSymbols(indexJob.id)).some(({ symbol }) => symbol === 'GSPC.INDX'));
	assert.equal(scheduledUsEquitiesDate(Date.parse('2026-11-27T18:29:59Z')), '2026-11-25');
	assert.equal(scheduledUsEquitiesDate(Date.parse('2026-11-27T18:30:00Z')), '2026-11-27');
});

test('the explicit EODHD mode schedules US work and requires the shared vault', async () => {
	const queue = fixtureQueue('eodhd');
	await queue.schedule('2026-12-08T16:00:00Z');
	const jobs = await store.listRecent();
	assert.equal(jobs.length, 1);
	assert.partialDeepStrictEqual(jobs[0], {
		provider: 'eodhd',
		exchange: 'US',
		mode: 'live',
		sessionDate: '2026-12-07'
	});
	const message = { jobId: jobs[0].id, generation: 0 };
	assert.deepEqual(queue.messages, [message]);
	assert.deepEqual(await queue.deliver(message), { acknowledgements: [message], retries: [] });
	assert.equal((await store.get(jobs[0].id))?.status, 'failed');
	assert.partialDeepStrictEqual((await store.listSymbols(jobs[0].id))[0], {
		status: 'failed',
		errorCode: 'not_configured'
	});
	assert.equal(
		await db.prepare('SELECT COUNT(*) AS count FROM market_import_jobs').first('count'),
		0
	);
});

test('explicit J-Quants mode plans the whole market and stops both stages without configuration', async () => {
	const queue = fixtureQueue('jquants');
	await queue.schedule('2026-12-08T16:00:00Z');
	const jobs = await store.listRecent();
	assert.equal(jobs.length, 1);
	assert.partialDeepStrictEqual(jobs[0], {
		provider: 'jquants',
		exchange: 'JP',
		mode: 'live',
		sessionDate: '2026-12-08'
	});
	const message = { jobId: jobs[0].id, generation: 0 };
	assert.deepEqual(await queue.deliver(message), { acknowledgements: [message], retries: [] });
	assert.deepEqual(
		(await store.listSymbols(jobs[0].id)).map(({ symbol, status }) => [symbol, status]),
		[
			['@master', 'failed'],
			['@prices', 'failed']
		]
	);
});

function byJobId(left: ScanMessage, right: ScanMessage) {
	return left.jobId.localeCompare(right.jobId);
}
