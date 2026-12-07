import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketBudget, marketBudgetLimits } from '../../apps/web/src/lib/server/market-budget.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import {
	advanceTopixBackfill,
	startTopixPlan
} from '../../apps/web/src/lib/server/market-topix-backfill-runner.ts';
import { MarketTopixBackfillStore } from '../../apps/web/src/lib/server/market-topix-backfill-store.ts';
import {
	getTopixReadiness,
	topixId,
	topixSchedule
} from '../../apps/web/src/lib/server/market-topix-readiness.ts';
import { loadMarketVaultKey, MarketVault } from '../../apps/web/src/lib/server/market-vault.ts';

type TopixEnv = Parameters<typeof advanceTopixBackfill>[1];
const runtime = new Miniflare({
	modules: true,
	script: 'export default {}',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: R2Bucket;
let env: TopixEnv;
const mockOwnerToken = 'synthetic-topix-owner';
const mockProviderKey = 'synthetic-jquants-key';
const mockVaultKey = Buffer.alloc(32, 87).toString('base64');
const pending: { runId: string; delay?: number }[] = [];
const calls: { from: string; to: string }[] = [];
let limitNext = false;
let omittedDate: string | null = null;
let now = 0;
const readClock = () => now;

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const name of [
		'008_passkeys',
		'009_market_credentials',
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
		'060_market_topix_backfill'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		const statements = name.startsWith('041') ? sql.trim().split(/\n\s*\n/) : sql.split(';');
		await db.batch(
			statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement))
		);
	}
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	env = {
		DB: db,
		HISTORY: bucket,
		MARKET_TOPIX_MODE: 'live',
		MARKET_DATA_VAULT_KEY: mockVaultKey,
		TOPIX_BACKFILL: {
			metrics: async () => metrics,
			async send(body, options) {
				pending.push({ ...body, delay: options?.delaySeconds });
				return { metadata: { metrics } };
			},
			async sendBatch(messages) {
				for (const { body, delaySeconds } of messages)
					pending.push({ ...body, delay: delaySeconds });
				return { metadata: { metrics } };
			}
		}
	};
	const issuedAt = Date.now();
	await db.batch([
		db.prepare("INSERT INTO passkey_owner VALUES (1,'synthetic-topix')"),
		db.prepare(`INSERT INTO passkey_credentials
			(id,label,public_key,sign_count,transports,created_at)
			VALUES ('synthetic','test',x'00',0,'[]',0)`),
		db
			.prepare("INSERT INTO passkey_sessions VALUES (?1,'synthetic',?2,?3)")
			.bind(mockOwnerToken, issuedAt, issuedAt + 60 * 60_000)
	]);
	const key = await loadMarketVaultKey(mockVaultKey);
	assert.ok(key);
	await new MarketVault(db, key).save('jquants', mockProviderKey, {
		tokenHash: mockOwnerToken,
		issuedAt
	});
	await new MarketBudget(db, marketBudgetLimits(env)).setPolicy('jquants', {
		daily: 100,
		monthly: 300
	});

	// The application clock and D1 clock both authorize the lease. Select a fixed
	// post-close offset from a JP trading date safely ahead of the test's real clock.
	const schedule = exchangeSessions('JP', '2026-11-26', exchangeCalendarCoverage('JP').to);
	const wall = Date.now();
	const start = schedule?.find(({ closesAt }) => Date.parse(closesAt) >= wall);
	assert.ok(start);
	now = Date.parse(start.closesAt) + 3 * 3_600_000;
});

after(() => runtime.dispose());

const provider: typeof fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	assert.equal(url.origin, 'https://api.jquants.com');
	assert.equal(url.pathname, '/v2/indices/bars/daily/topix');
	assert.equal(new Headers(init?.headers).get('x-api-key'), mockProviderKey);
	const from = url.searchParams.get('from');
	const to = url.searchParams.get('to');
	assert.ok(from && to);
	assert.equal(from.slice(0, 7), to.slice(0, 7));
	calls.push({ from, to });
	if (limitNext) {
		limitNext = false;
		return new Response(null, { status: 429, headers: { 'retry-after': '119' } });
	}
	const calendar = exchangeSessions('JP', from, to);
	assert.ok(calendar);
	return Response.json({
		data: calendar
			.filter(({ date }) => date !== omittedDate)
			.map(({ date }) => {
				const open = 1000 + Number(date.slice(-2));
				return { Date: date, O: open, H: open + 4, L: open - 2, C: open + 1 };
			})
	});
};

async function deliver(runId: string, fetchImpl = provider) {
	await advanceTopixBackfill(runId, env, { now: readClock, fetchImpl });
}

async function finish(runId: string, plans: MarketTopixBackfillStore) {
	for (let deliveries = 0; deliveries < 40; deliveries++) {
		const run = await plans.get(runId);
		assert.ok(run);
		if (run.status !== 'running') return run;
		now = Math.max(now + 65_000, run.availableAt);
		await deliver(runId);
	}
	assert.fail('TOPIX plan did not reach a terminal state within the delivery bound');
}

test('bootstraps exact 301 witnessed TOPIX dates, recovers a saved receipt and rolls one trading date', async () => {
	const plans = new MarketTopixBackfillStore(db, { now: readClock });
	const imports = new MarketImportStore(db, bucket);
	const schedule = topixSchedule(now);
	assert.ok(schedule);
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'missing_history');
	const initial = await startTopixPlan(db, bucket, { mode: 'live', kind: 'bootstrap', now });
	assert.ok(initial);

	// Lose the first job checkpoint after the native receipt successfully commits.
	await db
		.prepare(
			`CREATE TRIGGER synthetic_lost_topix_checkpoint
		BEFORE UPDATE OF status ON market_topix_backfill_windows WHEN NEW.status = 'imported'
		BEGIN SELECT RAISE(ABORT, 'synthetic lost checkpoint'); END;`
		)
		.run();
	try {
		await deliver(initial.runId);
	} finally {
		await db.prepare('DROP TRIGGER synthetic_lost_topix_checkpoint').run();
	}
	assert.equal(calls.length, 1);
	const [receipt] = await imports.listImports();
	assert.ok(receipt && receipt.received > 0);
	const savedWitness = () =>
		db
			.prepare('SELECT witnessed_at FROM market_import_capture_witnesses WHERE import_id=?')
			.bind(receipt.id)
			.first('witnessed_at');
	assert.equal(await savedWitness(), null);
	const unmarked = await plans.get(initial.runId);
	assert.equal(unmarked?.cursor, 0);
	assert.equal(unmarked?.status, 'running');
	assert.ok(unmarked);
	now = Math.max(now + 65_000, unmarked.availableAt);
	await deliver(initial.runId, async () => {
		throw new Error('Durable replay must not refetch');
	});
	assert.equal(calls.length, 1);
	assert.equal((await imports.listImports()).length, 1);
	assert.equal((await plans.listWindows(initial.runId))[0]?.status, 'imported');
	assert.equal(await savedWitness(), null);

	const bootstrapped = await finish(initial.runId, plans);
	assert.equal(bootstrapped.status, 'complete');
	assert.equal(bootstrapped.anchor, schedule.anchor);
	assert.equal(bootstrapped.verifiedCount, 301);
	assert.equal(typeof (await savedWitness()), 'string');
	assert.equal(calls.length, initial.windowCount);
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'ready');
	const instrument = await imports.getInstrument(topixId);
	assert.ok(instrument);
	const { input } = await prepareMarketAnalysisInput(
		imports,
		instrument,
		schedule.anchor,
		new Date(now).toISOString()
	);
	assert.deepEqual(
		input?.benchmark_bars?.map(({ session }) => session),
		schedule.dates
	);
	assert.ok(
		input?.benchmark_bars?.every(
			({ adjustment_policy, volume }) => adjustment_policy === 'raw' && volume === null
		)
	);
	assert.equal(
		await db.prepare('SELECT count(*) AS n FROM market_import_capture_witnesses').first('n'),
		initial.windowCount
	);
	assert.equal(
		await db.prepare('SELECT count(*) AS n FROM market_bar_observations').first('n'),
		301
	);
	await deliver(initial.runId);
	assert.equal(calls.length, initial.windowCount);

	// Revisions in separate single-day objects can exceed the existing history read limit.
	const datesByMonth = new Map<string, string[]>();
	for (const date of schedule.dates) {
		const month = date.slice(0, 7);
		const monthDates = datesByMonth.get(month) ?? [];
		monthDates.push(date);
		datesByMonth.set(month, monthDates);
	}
	const fragmentedDates = [...datesByMonth.values()].find((dates) => dates.length >= 20);
	assert.ok(fragmentedDates);
	now += 65_000;
	const observedAt = new Date(now).toISOString();
	for (const [index, session] of fragmentedDates.slice(0, 12).entries()) {
		const open = 2_000 + index;
		await imports.save({
			instrument,
			from: session,
			to: session,
			requests: 1,
			observedAt,
			bars: [
				{
					session,
					open,
					high: open + 2,
					low: open - 1,
					close: open + 1,
					basis: 'raw',
					adjustedClose: null,
					volume: null,
					availableAt: observedAt,
					revision: 'synthetic-fragmented-' + session
				}
			]
		});
	}
	const observations = () =>
		db
			.prepare(
				'SELECT session,available_at FROM market_bar_observations ORDER BY session,available_at,job_order'
			)
			.all();
	const oldObserved = await observations();
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'history_read_limit');
	const repair = await startTopixPlan(db, bucket, { mode: 'live', kind: 'repair', now });
	assert.ok(repair);
	const repairWindows = await plans.listWindows(repair.runId);
	assert.ok(repairWindows.length > 0 && repairWindows.every((window) => window.verifyOnly));
	const compacted = await finish(repair.runId, plans);
	assert.equal(compacted.status, 'complete');
	assert.equal(compacted.verifiedCount, 301);
	assert.equal(calls.length, initial.windowCount);
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'ready');
	assert.deepEqual((await observations()).results, oldObserved.results);

	const nextSession = exchangeSessions(
		'JP',
		schedule.anchor,
		exchangeCalendarCoverage('JP').to
	)?.[1];
	assert.ok(nextSession);
	now = Date.parse(nextSession.closesAt) + 3 * 3_600_000;
	const previousCount = calls.length;
	const roll = await startTopixPlan(db, bucket, { mode: 'live', kind: 'roll_forward', now });
	assert.ok(roll);
	assert.equal(roll.anchor, nextSession.date);

	limitNext = true;
	for (let count = 0; count < 40 && calls.length === previousCount; count++) {
		const current = await plans.get(roll.runId);
		assert.ok(current && current.status === 'running');
		now = Math.max(now + 65_000, current.availableAt);
		await deliver(roll.runId);
	}
	assert.equal(calls.length, previousCount + 1);
	const delayed = await plans.get(roll.runId);
	assert.equal(delayed?.waitReason, 'rate_limited');
	assert.ok(delayed && delayed.availableAt >= now + 119_000);
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'missing_history');
	await deliver(roll.runId);
	assert.equal(calls.length, previousCount + 1);
	const advanced = await finish(roll.runId, plans);
	assert.equal(advanced.status, 'complete');
	assert.equal(advanced.verifiedCount, 301);
	assert.deepEqual(calls.slice(previousCount), [
		{ from: nextSession.date, to: nextSession.date },
		{ from: nextSession.date, to: nextSession.date }
	]);
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'ready');
	const renewed = await observations();
	assert.deepEqual(renewed.results.slice(0, -1), oldObserved.results);
	assert.equal(renewed.results.length, oldObserved.results.length + 1);
	assert.equal(
		await db.prepare('SELECT count(*) AS n FROM market_import_capture_witnesses').first('n'),
		initial.windowCount + 1
	);
});

test('an omitted TOPIX date stays missing and fixture or disabled execution never fetches', async () => {
	const nextSession = exchangeSessions(
		'JP',
		topixSchedule(now)!.anchor,
		exchangeCalendarCoverage('JP').to
	)?.[1];
	assert.ok(nextSession);
	now = Date.parse(nextSession.closesAt) + 3 * 3_600_000;
	const plans = new MarketTopixBackfillStore(db, { now: readClock });
	const roll = await startTopixPlan(db, bucket, { mode: 'live', kind: 'roll_forward', now });
	assert.ok(roll);
	const before = await plans.get(roll.runId);
	const failExternal: typeof fetch = async () => {
		assert.fail('Unexpected provider request');
	};
	await advanceTopixBackfill(
		roll.runId,
		{ ...env, MARKET_TOPIX_MODE: 'disabled' },
		{ now: readClock, fetchImpl: failExternal }
	);
	await advanceTopixBackfill(
		roll.runId,
		{ ...env, MARKET_TOPIX_MODE: 'fixture' },
		{ now: readClock, fetchImpl: failExternal }
	);
	assert.deepEqual(await plans.get(roll.runId), before);
	omittedDate = nextSession.date;
	const finished = await finish(roll.runId, plans);
	assert.equal(finished.status, 'partial');
	assert.equal((await getTopixReadiness(db, bucket, now)).state, 'missing_history');
	assert.equal((await getTopixReadiness(db, bucket, now)).saved, 300);
	omittedDate = null;
});
