import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Bar, Instrument, SignalEvent } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import type { MarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';
import type { AnalysisLease } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	privateAnalysisWorker,
	privateAnalysisWorkerClaimNext
} from '../../apps/web/src/lib/server/v03/private-http.ts';
import { WatchlistAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';
import { createWatchlistAnalysisWorker } from '../../apps/web/src/watchlist-analysis-worker.ts';

const session = '2026-08-20';
const observation = `${session}T08:05:00.000Z`;
const completion = `${session}T08:10:00.000Z`;
const firstCron = `${session}T08:15:00.000Z`;
const stock: Instrument = {
	id: 'jquants:72030',
	provider: 'jquants',
	symbol: '72030',
	name: 'Synthetic Japan Stock',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};
const topix: Instrument = {
	...stock,
	id: 'jquants:TOPIX',
	symbol: 'TOPIX',
	name: 'TOPIX',
	asset: 'index'
};
type JobMessage = { jobId: string };
type WorkerEnv = Parameters<ReturnType<typeof createWatchlistAnalysisWorker>['scheduled']>[1];
type ScheduleState = { status: string; availableAt: number; preparationId: string | null };

function bar(date: string, observedAt: string, close: number): Bar {
	return {
		session: date,
		open: close,
		high: close + 2,
		low: close - 2,
		close,
		volume: 1_000_000,
		volumeBasis: 'raw',
		adjustedClose: null,
		adjustment: { kind: 'none', factor: 1 },
		availableAt: observedAt,
		basis: 'raw',
		revision: `synthetic-${close}`
	};
}

async function createFixture(
	t: TestContext,
	mode = 'enabled',
	{
		outcomesMode,
		outcomeTables = false,
		alertsMode,
		alertTables = false,
		liveAlertTables = false
	}: {
		outcomesMode?: string;
		outcomeTables?: boolean;
		alertsMode?: string;
		alertTables?: boolean;
		liveAlertTables?: boolean;
	} = {}
) {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default { fetch() { return new Response(null); } }',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const { DB: db, HISTORY: bucket } = await runtime.getBindings<{
		DB: D1Database;
		HISTORY: R2Bucket;
	}>();
	for (const filename of [
		'002_analysis_batch',
		'010_market_import',
		'012_market_watchlist',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'020_analysis_source',
		'021_analysis_scope',
		'022_private_watchlist_preparation',
		'023_private_watchlist_schedule',
		'024_watchlist_chunk_inputs',
		'034_watchlist_preparation_progress',
		...(outcomeTables || alertTables
			? [
					'025_watchlist_chunk_results',
					'027_private_watchlist_outcomes',
					'032_watchlist_rank_values',
					'033_watchlist_ranked_parts',
					'035_watchlist_ranking_index',
					'036_watchlist_publication_reads',
					'037_watchlist_staged_publication_events'
				]
			: []),
		...(outcomeTables
			? [
					'028_private_watchlist_evaluations',
					'039_private_watchlist_cohorts',
					'043_private_watchlist_holdouts'
				]
			: []),
		...(alertTables || liveAlertTables ? ['049_private_watchlist_digests'] : []),
		...(alertTables
			? [
					'029_private_watchlist_alerts',
					'050_private_watchlist_mock_digest',
					'030_private_watchlist_mock_receipts'
				]
			: []),
		...(liveAlertTables
			? [
					'044_private_watchlist_discord',
					'051_private_watchlist_discord_digest',
					'045_private_watchlist_telegram',
					'052_private_watchlist_telegram_digest',
					'047_private_watchlist_email_alerts',
					'053_private_watchlist_email_digest',
					'048_private_watchlist_webhook_alerts',
					'054_private_watchlist_webhook_digest'
				]
			: [])
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${filename}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}

	let now = Date.parse(observation);
	const clock = () => now;
	const worker = createWatchlistAnalysisWorker({ now: clock });
	const sent: JobMessage[] = [];
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	const response = { metadata: { metrics } };
	let failSend = false;
	function publish(bodies: JobMessage[]) {
		if (failSend) {
			failSend = false;
			throw new Error('Synthetic queue publication failure');
		}
		sent.push(...bodies);
		return response;
	}
	const env: WorkerEnv = {
		DB: db,
		HISTORY: bucket,
		WATCHLIST_ANALYSIS_MODE: mode,
		WATCHLIST_OUTCOMES_MODE: outcomesMode,
		WATCHLIST_ALERTS_MODE: alertsMode,
		WATCHLIST_ANALYSIS_JOBS: {
			metrics: async () => metrics,
			send: async (body) => publish([body]),
			sendBatch: async (batch) => publish(Array.from(batch, ({ body }) => body))
		}
	};

	return {
		db,
		bucket,
		sent,
		failNextSend() {
			failSend = true;
		},
		async completeJpScan() {
			now = Date.parse(observation);
			const scans = new MarketDailyScanStore(db, { now: clock, leaseMs: 60 * 60_000 });
			const pages = new MarketJQuantsPageStore(db, bucket, { now: clock });
			const job = await scans.ensure({ provider: 'jquants', exchange: 'JP', sessionDate: session });
			const lease = await scans.claim(job.id);
			assert.ok(lease);
			const { leaseToken } = lease;
			const scope = {
				jobId: job.id,
				sessionDate: session,
				leaseToken,
				observedAt: observation,
				cursor: null,
				nextCursor: null
			};
			const master = await scans.next(job.id, leaseToken);
			assert.equal(master?.symbol, '@master');
			await pages.savePage({
				...scope,
				phase: 'master',
				items: [{ code: stock.symbol, instrument: stock }]
			});
			await scans.checkpoint(job.id, leaseToken, master, null);
			const prices = await scans.next(job.id, leaseToken);
			assert.equal(prices?.symbol, '@prices');
			await pages.savePage({
				...scope,
				phase: 'prices',
				skipped: 0,
				items: [{ code: stock.symbol, bar: bar(session, observation, 111) }]
			});
			now = Date.parse(completion);
			assert.equal((await scans.checkpoint(job.id, leaseToken, prices, null))?.status, 'complete');
			return job.id;
		},
		async schedule(
			at = firstCron,
			overrides: Partial<
				Pick<
					WorkerEnv,
					| 'AUTH_ORIGIN'
					| 'MARKET_DATA_VAULT_KEY'
					| 'WATCHLIST_ALERTS_MODE'
					| 'WATCHLIST_EMAIL'
					| 'WATCHLIST_WEBHOOK_RECEIVER'
					| 'WATCHLIST_WEBHOOK_TARGET'
				>
			> = {}
		) {
			now = Date.parse(at);
			await worker.scheduled(
				{ scheduledTime: now, cron: '*/5 * * * *', noRetry() {} },
				{ ...env, ...overrides }
			);
		},
		async deliver(...bodies: JobMessage[]) {
			const acked: JobMessage[] = [];
			const retried: JobMessage[] = [];
			await worker.queue(
				{
					queue: 'trendivis-watchlist-analysis-local',
					metadata: { metrics },
					messages: bodies.map((body) => ({
						id: crypto.randomUUID(),
						timestamp: new Date(now),
						attempts: 1,
						body,
						ack() {
							acked.push(body);
						},
						retry() {
							retried.push(body);
						}
					})),
					ackAll() {
						acked.push(...bodies);
					},
					retryAll() {
						retried.push(...bodies);
					}
				},
				env
			);
			return { acked, retried };
		},
		countSchedules() {
			return db
				.prepare('SELECT COUNT(*) AS count FROM private_watchlist_schedule')
				.first<number>('count');
		},
		scheduleState() {
			return db
				.prepare(
					'SELECT status, available_at AS availableAt, preparation_id AS preparationId FROM private_watchlist_schedule'
				)
				.first<ScheduleState>();
		}
	};
}

async function saveCapturedSignals(db: D1Database, ids: string[]) {
	await db.batch(
		ids.map((id) => {
			const event: SignalEvent = {
				event_id: id,
				instrument_id: stock.id,
				strategy_id: 'breakout_20',
				strategy_version: 'synthetic-strategy',
				engine_version: 'synthetic-engine',
				data_revision: 'synthetic-revision',
				event_date: session,
				observed_date: session,
				observed_at: observation,
				direction: 'bull',
				score: 90,
				quality_flags: [],
				evidence_ids: []
			};
			return db
				.prepare(
					`INSERT INTO private_watchlist_signals
				(event_id, instrument_id, first_run_key, first_published_at, event_json, first_input_manifest_hash, first_session_date)
				VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					id,
					stock.id,
					'a'.repeat(64),
					firstCron,
					JSON.stringify(event),
					'b'.repeat(64),
					session
				);
		})
	);
}

function readOutcomePlans(db: D1Database) {
	return db
		.prepare(
			`SELECT event_id, horizon, entry_date, due_at FROM private_watchlist_evaluations
		ORDER BY event_id, horizon`
		)
		.all<{ event_id: string; horizon: number; entry_date: string; due_at: string }>();
}

test('outcomes require explicit enablement and are idle on a trigger with a paused outcome mode', async (t) => {
	const fixture = await createFixture(t, 'disabled', {
		outcomesMode: 'disabled',
		outcomeTables: true
	});
	await saveCapturedSignals(fixture.db, ['a']);
	await fixture.schedule();
	assert.deepEqual((await readOutcomePlans(fixture.db)).results, []);
});

test('Cron advances one stored outcome plan while watchlist preparation is paused', async (t) => {
	const fixture = await createFixture(t, 'disabled', {
		outcomesMode: 'enabled',
		outcomeTables: true
	});
	await saveCapturedSignals(fixture.db, ['a', 'b']);
	await fixture.schedule(completion);
	assert.deepEqual((await readOutcomePlans(fixture.db)).results, []);
	await fixture.schedule();
	const { results } = await readOutcomePlans(fixture.db);
	assert.deepEqual(
		results.map(({ event_id, horizon }) => [event_id, horizon]),
		[
			['a', 1],
			['a', 5],
			['a', 20],
			['a', 60]
		]
	);
	assert.equal(results[0].entry_date, '2026-08-21');
	assert.equal(results[0].due_at, '2026-08-23T06:30:00.000Z');
	await fixture.schedule(`${session}T08:20:00.000Z`);
	assert.equal((await readOutcomePlans(fixture.db)).results.length, 8);
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual(fixture.sent, []);
});

test('Cron advances stored outcomes even when preparation dispatch fails', async (t) => {
	const fixture = await createFixture(t, 'enabled', {
		outcomesMode: 'enabled',
		outcomeTables: true
	});
	await saveCapturedSignals(fixture.db, ['a']);
	await fixture.completeJpScan();
	fixture.failNextSend();
	await assert.rejects(fixture.schedule());
	assert.equal((await readOutcomePlans(fixture.db)).results.length, 4);
	assert.equal(await fixture.countSchedules(), 1);
});

test('outcome storage failures emit a generic warning while Cron dispatches preparation', async (t) => {
	const fixture = await createFixture(t, 'enabled', { outcomesMode: 'enabled' });
	const warning = t.mock.method(console, 'warn', () => {});
	const jobId = await fixture.completeJpScan();
	await fixture.schedule();
	assert.deepEqual(fixture.sent, [{ jobId }]);
	assert.deepEqual(
		warning.mock.calls.map(({ arguments: args }) => args),
		[[{ event: 'watchlist_outcomes_schedule_failed' }]]
	);
});

function enableAlertPolicy(db: D1Database) {
	return db
		.prepare('UPDATE private_watchlist_alert_policy SET enabled = 1, activated_at = ? WHERE id = 1')
		.bind(observation)
		.run();
}

async function readAlertEvents(db: D1Database) {
	const { results } = await db
		.prepare('SELECT event_id FROM private_watchlist_alerts ORDER BY id')
		.all<{ event_id: string }>();
	return results.map(({ event_id }) => event_id);
}

test('the owner alert policy does not enable Cron alert processing by itself', async (t) => {
	const fixture = await createFixture(t, 'disabled', { alertTables: true, outcomeTables: true });
	await enableAlertPolicy(fixture.db);
	await saveCapturedSignals(fixture.db, ['a']);
	await fixture.schedule();
	assert.deepEqual(await readAlertEvents(fixture.db), []);
});

test('Cron records one alert decision independently of paused preparation and outcome tracking', async (t) => {
	const fixture = await createFixture(t, 'disabled', {
		alertsMode: 'enabled',
		alertTables: true,
		outcomeTables: true
	});
	await enableAlertPolicy(fixture.db);
	await saveCapturedSignals(fixture.db, ['a', 'b']);
	await fixture.schedule();
	assert.deepEqual(await readAlertEvents(fixture.db), ['a']);
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual((await readOutcomePlans(fixture.db)).results, []);
	assert.deepEqual(fixture.sent, []);
});

test('an alert storage failure is logged while Cron continues preparation and outcome tracking', async (t) => {
	const fixture = await createFixture(t, 'enabled', {
		alertsMode: 'enabled',
		outcomesMode: 'enabled',
		outcomeTables: true
	});
	const warning = t.mock.method(console, 'warn', () => {});
	await saveCapturedSignals(fixture.db, ['a']);
	const jobId = await fixture.completeJpScan();
	await fixture.schedule();
	assert.deepEqual(fixture.sent, [{ jobId }]);
	assert.equal((await readOutcomePlans(fixture.db)).results.length, 4);
	assert.deepEqual(
		warning.mock.calls.map(({ arguments: args }) => args),
		[[{ event: 'watchlist_alerts_schedule_failed' }]]
	);
});

test('Cron recovers started sends even when delivery bindings were removed or Discord storage fails', async (t) => {
	const fixture = await createFixture(t, 'disabled', { alertTables: true, liveAlertTables: true });
	const { db } = fixture;
	const options = {
		AUTH_ORIGIN: 'https://watchlist.invalid',
		MARKET_DATA_VAULT_KEY: btoa('1'.repeat(32))
	};
	await saveCapturedSignals(db, ['recovery']);
	// An expired send with a durable start marker can only be reconciled as uncertain.
	for (const destination of ['discord', 'telegram', 'email', 'webhook'] as const) {
		await db
			.prepare(
				`INSERT INTO private_watchlist_${destination}_alerts
				(event_id, destination, first_run_key, first_published_at, instrument_id, strategy_id,
				 direction, admission_day, admitted, cooldown_until_date, status, payload_json,
				 created_at, available_at, attempts, lease_token, lease_expires_at, sending_at)
				VALUES ('recovery', ?1, ?2, ?3, ?4, 'breakout_20', 'bull', ?5, 1, ?5, 'leased', '{}',
				 ?3, ?3, 1, 'synthetic-lease', ?3, ?3)`
			)
			.bind(destination, 'a'.repeat(64), observation, stock.id, session)
			.run();
	}
	const telegramStatus = () =>
		db.prepare('SELECT status FROM private_watchlist_telegram_alerts').first('status');
	const emailStatus = () =>
		db.prepare('SELECT status FROM private_watchlist_email_alerts').first('status');
	const webhookStatus = () =>
		db.prepare('SELECT status FROM private_watchlist_webhook_alerts').first('status');
	let sends = 0;
	const binding = {
		async send() {
			sends++;
			return { messageId: '<unexpected@alerts.invalid>' };
		}
	};
	const receiver = {
		async fetch() {
			sends++;
			return new Response(null, { status: 500 });
		}
	};
	const transports = {
		WATCHLIST_EMAIL: binding,
		WATCHLIST_WEBHOOK_RECEIVER: receiver,
		WATCHLIST_WEBHOOK_TARGET: 'local-receiver'
	};
	await fixture.schedule(firstCron, { ...options, ...transports });
	assert.equal(await telegramStatus(), 'leased');
	assert.equal(await emailStatus(), 'leased');
	assert.equal(await webhookStatus(), 'leased');
	await fixture.schedule(firstCron, {
		...options,
		AUTH_ORIGIN: 'http://localhost:5173',
		...transports,
		WATCHLIST_ALERTS_MODE: 'enabled'
	});
	assert.equal(await telegramStatus(), 'leased');
	assert.equal(await emailStatus(), 'leased');
	assert.equal(await webhookStatus(), 'leased');
	await fixture.schedule(firstCron, {
		...options,
		MARKET_DATA_VAULT_KEY: 'invalid',
		...transports,
		WATCHLIST_ALERTS_MODE: 'enabled'
	});
	assert.equal(await telegramStatus(), 'leased');
	assert.equal(await emailStatus(), 'leased');
	assert.equal(await webhookStatus(), 'leased');

	// A Discord storage failure must not block the other channels from recovering.
	await db.prepare('DROP TABLE private_watchlist_discord_alerts').run();
	const warning = t.mock.method(console, 'warn', () => {});
	await fixture.schedule(firstCron, { ...options, WATCHLIST_ALERTS_MODE: 'enabled' });
	assert.equal(await telegramStatus(), 'uncertain');
	assert.equal(await emailStatus(), 'uncertain');
	assert.equal(await webhookStatus(), 'uncertain');
	assert.deepEqual(
		warning.mock.calls.map(({ arguments: args }) => args),
		[[{ event: 'watchlist_discord_schedule_failed' }]]
	);
	await fixture.schedule(firstCron, {
		...options,
		WATCHLIST_ALERTS_MODE: 'enabled',
		...transports
	});
	assert.equal(await emailStatus(), 'uncertain');
	assert.equal(await webhookStatus(), 'uncertain');
	assert.equal(sends, 0);
});

test('disabled watchlist handlers leave an eligible JP scan and its storage alone', async (t) => {
	const fixture = await createFixture(t, 'disabled');
	const jobId = await fixture.completeJpScan();
	const before = (await fixture.bucket.list()).objects.map(({ key }) => key);

	await fixture.schedule();
	assert.deepEqual(await fixture.deliver({ jobId }), { acked: [{ jobId }], retried: [] });
	assert.deepEqual(fixture.sent, []);
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual(
		(await fixture.bucket.list()).objects.map(({ key }) => key),
		before
	);
});

test('Cron discovers only a completed live JP scan whose entire page chain is indexed', async (t) => {
	const fixture = await createFixture(t);
	const { db } = fixture;
	const jobId = await fixture.completeJpScan();
	await db
		.prepare(
			`INSERT INTO market_daily_scans
			(id, mode, provider, exchange, session_date, status, available_at)
			VALUES ('synthetic-us', 'live', 'eodhd', 'US', ?, 'complete', ?)`
		)
		.bind(session, Date.parse(completion))
		.run();
	await db.prepare("UPDATE market_daily_scans SET mode = 'fixture' WHERE id = ?").bind(jobId).run();
	await fixture.schedule();
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual(fixture.sent, []);
	const malformed = { jobId: 'not-a-scan-uuid' };
	const missing = { jobId: crypto.randomUUID() };
	assert.deepEqual(await fixture.deliver(malformed, missing), {
		acked: [malformed, missing],
		retried: []
	});
	assert.equal(await fixture.countSchedules(), 0);

	await db
		.prepare("UPDATE market_daily_scans SET mode = 'live', status = 'partial' WHERE id = ?")
		.bind(jobId)
		.run();
	await fixture.schedule();
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual(fixture.sent, []);

	await db.batch([
		db.prepare("UPDATE market_daily_scans SET status = 'complete' WHERE id = ?").bind(jobId),
		db
			.prepare(
				"UPDATE market_jquants_pages SET symbols_indexed = 0 WHERE job_id = ? AND phase = 'prices'"
			)
			.bind(jobId)
	]);
	await fixture.schedule();
	assert.equal(await fixture.countSchedules(), 0);
	assert.deepEqual(fixture.sent, []);

	await db
		.prepare(
			"UPDATE market_jquants_pages SET symbols_indexed = 1 WHERE job_id = ? AND phase = 'prices'"
		)
		.bind(jobId)
		.run();
	await fixture.schedule();
	assert.equal(await fixture.countSchedules(), 1);
	assert.deepEqual(fixture.sent, [{ jobId }]);
});

function workerRequest(
	db: D1Database,
	bucket: R2Bucket,
	path: string,
	params: Record<string, string> = {},
	body: Record<string, unknown> = {}
) {
	const url = new URL('/api/v1/private-analysis/worker/' + path, 'https://trendivis.example');
	return {
		url,
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}),
		params,
		locals: { authOrigin: new URL(url.origin), passkeySession: null, privateAnalysisWorker: true },
		platform: { env: { DB: db, HISTORY: bucket } }
	};
}

test('lost dispatch and failed follow-up recover into one watchlist run at its frozen cutoff', async (t) => {
	const fixture = await createFixture(t);
	const { db, bucket, sent } = fixture;
	const history = new MarketImportStore(db, bucket);
	const watchlist = new MarketWatchlistStore(db);
	const workspace = new WatchlistAnalysisWorkspace(db, bucket);
	const calendar = exchangeSessions('JP', '2025-01-01', session)?.slice(-301);
	assert.equal(calendar?.length, 301);
	const previous = calendar.slice(0, -1);
	await history.save({
		instrument: stock,
		bars: previous.map(({ date }) => bar(date, observation, 100)),
		from: previous[0].date,
		to: previous[previous.length - 1].date,
		requests: 1,
		observedAt: observation
	});
	await watchlist.add('jquants', '7203 9984');
	await watchlist.add('eodhd', 'AAPL');
	const jobId = await fixture.completeJpScan();
	const message = { jobId };
	await fixture.schedule();
	assert.deepEqual(sent.splice(0), [message]);
	// Cron rediscovers durable due work after the first dispatch is lost.
	await fixture.schedule();
	assert.equal(await fixture.countSchedules(), 1);
	assert.deepEqual(sent.splice(0), [message]);
	assert.deepEqual(await fixture.deliver(message), { acked: [message], retried: [] });
	const waiting = await fixture.scheduleState();
	assert.ok(waiting);
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.preparationId, null);
	assert.ok(waiting.availableAt > Date.parse(firstCron));
	await fixture.schedule();
	assert.deepEqual(sent, []);

	const topixAt = `${session}T08:16:00.000Z`;
	await history.save({
		instrument: topix,
		bars: calendar.map(({ date }) => ({ ...bar(date, topixAt, 1000), volume: null })),
		from: calendar[0].date,
		to: session,
		requests: 1,
		observedAt: topixAt
	});
	const qualifiedAt = new Date(Math.max(waiting.availableAt, Date.parse(topixAt))).toISOString();
	await fixture.schedule(qualifiedAt);
	assert.deepEqual(sent.splice(0), [message]);
	fixture.failNextSend();
	assert.deepEqual(await fixture.deliver(message), { acked: [], retried: [message] });
	assert.deepEqual(sent, []);
	const frozen = await fixture.scheduleState();
	assert.equal(frozen?.status, 'preparing');
	assert.ok(frozen.preparationId);
	const preparationId = frozen.preparationId;
	const initial = await workspace.preparation.get(preparationId);
	assert.equal(initial?.asOf, qualifiedAt);
	assert.deepEqual(initial.instrumentIds, [stock.id, 'jquants:99840']);
	assert.equal(initial.benchmarkStatus, 'ready');
	assert.equal(initial.remaining, 2);
	assert.equal(initial.ready, 0);

	// Changing the watchlist and correcting a bar after freezing must not change this run.
	await watchlist.setEnabled('jquants', '9984', false);
	await watchlist.add('jquants', '8306');
	const correctionAt = new Date(Date.parse(qualifiedAt) + 60_000).toISOString();
	await history.save({
		instrument: stock,
		bars: [bar(session, correctionAt, 140)],
		from: session,
		to: session,
		requests: 1,
		observedAt: correctionAt
	});
	await fixture.schedule(correctionAt);
	assert.deepEqual(sent.splice(0), [message]);
	assert.deepEqual(await fixture.deliver(message), { acked: [message], retried: [] });
	const first = await workspace.preparation.get(preparationId);
	assert.equal(first?.ready, 1);
	assert.equal(first.remaining, 1);
	assert.deepEqual(sent.splice(0), [message]);
	assert.deepEqual(await fixture.deliver(message), { acked: [message], retried: [] });
	const prepared = await workspace.preparation.get(preparationId);
	assert.equal(prepared?.status, 'ready');
	assert.equal(prepared.remaining, 0);
	assert.equal(prepared.exclusions[0]?.instrumentId, 'jquants:99840');
	assert.deepEqual(await workspace.batch.listRuns('JP'), []);
	assert.deepEqual(sent.splice(0), [message]);
	assert.deepEqual(await fixture.deliver(message, message), {
		acked: [message, message],
		retried: []
	});
	assert.equal((await fixture.scheduleState())?.status, 'queued');
	assert.equal(await fixture.countSchedules(), 1);
	assert.deepEqual(sent, []);
	await fixture.schedule(correctionAt);
	assert.deepEqual(sent, []);

	const claim = await privateAnalysisWorkerClaimNext(workerRequest(db, bucket, 'claim-next'));
	assert.equal(claim.status, 200);
	const { run, leaseToken } = (await claim.json()) as AnalysisLease;
	assert.deepEqual(run.eligibleInstrumentIds, [stock.id]);
	assert.equal((await workspace.preparation.get(preparationId))?.runKey, run.runKey);
	const input = await privateAnalysisWorker(
		workerRequest(
			db,
			bucket,
			run.runKey + '/input',
			{ run: run.runKey, action: 'input' },
			{ leaseToken }
		)
	);
	assert.equal(input.status, 200);
	const { input: wire } = (await input.json()) as { input: MarketAnalysisInput };
	assert.equal(wire.calendar.length, 301);
	assert.equal(wire.instruments[0].bars.at(-1)?.close, 111);
	assert.equal(wire.benchmark_bars?.at(-1)?.close, 1000);
	assert.equal(
		(await privateAnalysisWorkerClaimNext(workerRequest(db, bucket, 'claim-next'))).status,
		204
	);
});
