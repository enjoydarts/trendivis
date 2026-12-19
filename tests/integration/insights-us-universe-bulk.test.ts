import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import { advanceUsEtfBackfill } from '../../apps/web/src/lib/server/insights/us-etf-backfill-runner.ts';
import { advanceUsUniverse } from '../../apps/web/src/lib/server/insights/us-universe-runner.ts';
import { importedInstrumentProfile } from '../../apps/web/src/lib/server/insights/imported-instrument-profile.ts';
import { UsUniverseStore } from '../../apps/web/src/lib/server/insights/us-universe-store.ts';
import { publishCompletedUsUniverse } from '../../apps/web/src/lib/server/insights/us-universe-publish.ts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import { loadMarketVaultKey, MarketVault } from '../../apps/web/src/lib/server/market-vault.ts';
import { UsBulkHistoryStore } from '../../apps/web/src/lib/server/insights/us-bulk-history-store.ts';
import { createD1Usage } from '../../apps/web/src/lib/server/d1-usage.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const masterSecret = Buffer.alloc(32, 0xcc).toString('base64');
const previousSession = '2026-12-10';
const session = '2026-12-11';
const observedAt = Date.now() - 120_000;
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;
let vault: MarketVault;

before(async () => {
	db = await runtime.getD1Database('DB');
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const migration of [
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql',
		'008_passkeys.sql',
		'009_market_credentials.sql',
		'010_market_import.sql',
		'011_market_budgets.sql',
		'017_market_budget_policy.sql',
		'065_insights_us_universe.sql',
		'088_us_universe_claim_queue.sql',
		'077_insights_us_etfs.sql',
		'078_us_etf_backfill.sql',
		'079_insights_us_universe_recent_batches.sql',
		'081_us_bulk_history.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.map((part) => part.trim())
				.filter(Boolean)
				.map((part) => db.prepare(part))
		);
	}
	await db.batch([
		db.prepare("INSERT INTO passkey_owner (id, user_handle) VALUES (1, 'owner')"),
		db.prepare(
			"INSERT INTO passkey_credentials (id, label, public_key, sign_count, transports, created_at) VALUES ('fixture', 'Fixture key', x'01', 0, '[]', 0)"
		)
	]);
	const key = await loadMarketVaultKey(masterSecret);
	assert.ok(key);
	vault = new MarketVault(db, key);
});

after(async () => runtime.dispose());

test('bulk history symbol reads seek the compound index with bounded rows_read', async () => {
	const anchor = session;
	await new UsUniverseStore(db, history).ensureJob(anchor, [], `${anchor}T22:00:00.000Z`);
	const bulk = new UsBulkHistoryStore(db);
	await bulk.ensurePlan(anchor);
	const symbols = Array.from({ length: 1000 }, (_, index) => `S${String(index).padStart(4, '0')}`);
	for (const [dayIndex, date] of ['2026-12-09', '2026-12-10'].entries()) {
		const prices = new Map(
			symbols.map((symbol, index) => {
				const close = 100 + index + dayIndex;
				return [symbol, { close, volume: index, open: close - 1, high: close + 1, low: close - 2 }];
			})
		);
		await bulk.saveDay(
			anchor,
			date,
			prices,
			new Map(symbols.map((symbol) => [symbol, dayIndex ? 2 : 0.5]))
		);
	}
	await bulk.saveDay(
		anchor,
		'2026-12-10',
		new Map([['S0500', { close: 1, volume: 1 }]]),
		new Map()
	);
	const points: AnalyticsEngineDataPoint[] = [];
	const dataset: AnalyticsEngineDataset = {
		writeDataPoint(point) {
			if (point) points.push(point);
		}
	};
	const usage = createD1Usage(db, dataset, 'test');
	const measured = new UsBulkHistoryStore(usage.db);
	const result = await measured.readSymbol(anchor, 'S0500');
	usage.flush();
	assert.deepEqual(
		result.bars.map(({ session: date, close }) => [date, close]),
		[
			['2026-12-09', 600],
			['2026-12-10', 601]
		]
	);
	assert.deepEqual(result.splits, [
		{ session: '2026-12-09', priceFactor: 0.5 },
		{ session: '2026-12-10', priceFactor: 2 }
	]);
	assert.equal(points.length, 2);
	assert.ok(
		points.every((point) => point.blobs?.[0] === 'backfill.us' && point.doubles?.[4] === 0)
	);
	const rowsRead = points.reduce((sum, point) => sum + (point.doubles?.[0] ?? 0), 0);
	const rowsWritten = points.reduce((sum, point) => sum + (point.doubles?.[1] ?? 0), 0);
	assert.ok(rowsRead <= 10, `expected <=10 rows read, got ${rowsRead}`);
	assert.equal(rowsWritten, 0);
	const replay = await bulk.readSymbol(anchor, 'S0500');
	assert.deepEqual(replay, result);
});

async function prepare(seedPrevious = true) {
	await db.batch([
		db.prepare('DELETE FROM insights_latest_snapshots'),
		db.prepare('DELETE FROM insights_snapshots'),
		db.prepare('DELETE FROM insights_us_universe_jobs'),
		db.prepare('DELETE FROM insights_us_etf_backfill_jobs'),
		db.prepare('DELETE FROM market_budget_reservations'),
		db.prepare('DELETE FROM market_budget_policies'),
		db.prepare('DELETE FROM market_credentials'),
		db.prepare('DELETE FROM passkey_sessions')
	]);
	const objects = await history.list({ prefix: 'insights/us-universe/', limit: 1000 });
	await history.delete([
		...objects.objects.map(({ key }) => key),
		`insights/us-universe-bulk/${session}.json`,
		`insights/us-universe-bulk/${session}-etfs.json`
	]);
	const issuedAt = observedAt - 1000;
	const tokenHash = randomBytes(32).toString('base64url');
	await db
		.prepare(
			`INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at)
			 VALUES (?, 'fixture', ?, ?)`
		)
		.bind(tokenHash, issuedAt, observedAt + 60 * 60 * 1000)
		.run();
	await vault.save('eodhd', 'synthetic-eodhd-key', { tokenHash, issuedAt });
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 1000, 1000)"
		)
		.run();
	if (!seedPrevious) return;
	const store = new UsUniverseStore(db, history);
	const roster = [
		{
			symbol: 'AAAA',
			name: 'Alpha Inc.',
			venue: 'NYSE' as const,
			identity: 'AAAA.NYSE',
			securityId: 'AAAA.NYSE'
		},
		{
			symbol: 'BBBB',
			name: 'Beta Inc.',
			venue: 'Nasdaq' as const,
			identity: 'BBBB.NASDAQ',
			securityId: 'BBBB.NASDAQ'
		}
	];
	const previousFrom = new Date(`${previousSession}T00:00:00Z`);
	previousFrom.setUTCFullYear(previousFrom.getUTCFullYear() - 1);
	const previousStart = previousFrom.toISOString().slice(0, 10);
	const previousDates = exchangeSessions('US', previousStart, previousSession)?.map(
		({ date }) => date
	);
	assert.ok(previousDates?.length);
	await store.ensureJob(
		previousSession,
		roster,
		`${previousSession}T22:00:00.000Z`,
		observedAt - 1000
	);
	for (const [index, listing] of roster.entries()) {
		const token = `seed-${index}`;
		assert.equal(
			(await store.claimNext(previousSession, token, observedAt - 1000))?.symbol,
			listing.symbol
		);
		const capture = {
			symbol: listing.symbol,
			from: previousStart,
			to: previousSession,
			bars: previousDates.map((date, barIndex) => ({
				session: date,
				close: 90 + index + (barIndex % 5),
				volume: 1_000 + index + barIndex
			})),
			splits: []
		};
		await store.completeSymbol(
			previousSession,
			token,
			listing.symbol,
			{
				recentRows: {
					bars: capture.bars.slice(-65).map(({ session: date, close, volume }) => ({
						date,
						close,
						volume
					})),
					splits: []
				},
				rawBytes: new TextEncoder().encode(JSON.stringify(capture)),
				hasData: true
			},
			observedAt - 1000
		);
	}
}

test('US daily coverage combines finalized bulk history and daily jobs without duplicate dates', async () => {
	await prepare();
	const bulk = new UsBulkHistoryStore(db);
	const universe = new UsUniverseStore(db, history);
	await universe.ensureJob(
		session,
		[
			{
				symbol: 'AAAA',
				name: 'Alpha Inc.',
				venue: 'NYSE',
				identity: 'AAAA.NYSE',
				securityId: 'AAAA.NYSE'
			}
		],
		`${session}T22:00:00.000Z`
	);
	await bulk.ensurePlan(session);
	const prices = new Map([['AAAA', { close: 100, volume: 10 }]]);
	await bulk.saveDay(session, '2026-12-08', new Map(), new Map());
	for (const day of ['2026-12-09', previousSession, session]) {
		await bulk.saveDay(session, day, prices, new Map());
	}
	assert.deepEqual(await bulk.dailyCoverage(), {
		from: previousSession,
		to: previousSession,
		completed: 1
	});
	const plan = await bulk.currentProgress();
	assert.ok(plan);
	assert.equal(plan.status, 'running');
	assert.equal(plan.completed, 4);
	assert.equal(plan.to, session);
	assert.ok(plan.total > plan.completed);
	await db
		.prepare("UPDATE insights_us_universe_jobs SET status='complete' WHERE session_date=?")
		.bind(session)
		.run();
	await bulk.completePlan(session);
	assert.deepEqual(await bulk.dailyCoverage(), {
		from: '2026-12-09',
		to: session,
		completed: 3
	});
});

function bulkMock(calls: string[], pricesReady = true, includeEtf = false, day = session) {
	return async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url.pathname + url.search);
		if (url.pathname === '/api/user')
			return Response.json({
				dailyRateLimit: 1000,
				apiRequests: 0,
				apiRequestsDate: new Date(observedAt).toISOString().slice(0, 10),
				extraLimit: 0
			});
		if (url.pathname === '/api/exchange-symbol-list/US')
			return Response.json([
				{
					Code: 'AAAA',
					Name: 'Alpha Inc.',
					Exchange: 'NYSE',
					Currency: 'USD',
					Type: 'Common Stock'
				},
				{
					Code: 'BBBB',
					Name: 'Beta Inc.',
					Exchange: 'NASDAQ',
					Currency: 'USD',
					Type: 'Common Stock'
				},
				...(includeEtf
					? [
							{
								Code: 'FUND',
								Name: 'Fund ETF',
								Exchange: 'NYSE ARCA',
								Currency: 'USD',
								Type: 'ETF'
							}
						]
					: [])
			]);
		if (url.pathname === '/api/eod-bulk-last-day/US' && url.searchParams.get('type') === 'splits')
			return Response.json([{ code: 'AAAA', date: day, split: '2/1' }]);
		if (url.pathname === '/api/eod-bulk-last-day/US')
			return new Response(
				`Code,Ex,Date,Open,High,Low,Close,Adjusted_close,Volume\n${pricesReady ? `AAAA,NYSE,${day},101,101,101,101,101,1100\nBBBB,NASDAQ,${day},202,202,202,202,202,2200\n${includeEtf ? `FUND,NYSE ARCA,${day},52,55,51,53,53,1500\n` : ''}` : ''}`,
				{ headers: { 'content-type': 'text/csv' } }
			);
		if (url.pathname === '/api/eod/USDJPY.FOREX') return Response.json([{ date: day, close: 150 }]);
		throw new Error(`Unexpected provider call ${url.pathname}`);
	};
}

test('fresh US bulk capture seeds stocks and ETFs from dated prices and splits', async () => {
	await prepare(false);
	const historyDates = ['2025-12-12', previousSession, session];
	const calendarYears: ExchangeCalendarYears = {
		US: [2025, 2026].map((year) => {
			const holidays: string[] = [];
			for (
				const date = new Date(`${year}-01-01`);
				date.getUTCFullYear() === year;
				date.setUTCDate(date.getUTCDate() + 1)
			) {
				const day = date.toISOString().slice(0, 10);
				if (date.getUTCDay() > 0 && date.getUTCDay() < 6 && !historyDates.includes(day))
					holidays.push(day);
			}
			return { year, holidays, earlyCloses: {} };
		})
	};
	const calls: string[] = [];
	const provider = (async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		return bulkMock(calls, true, true, url.searchParams.get('date') ?? session)(input);
	}) as typeof fetch;
	const env = {
		DB: db,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: masterSecret,
		INSIGHTS_EODHD_MODE: 'bulk',
		INSIGHTS_US_BULK_HISTORY_MODE: 'enabled',
		INSIGHTS_US_BATCH_SIZE: 2,
		calendarYears
	};
	let result = await advanceUsUniverse(session, env, provider, observedAt);
	for (let attempt = 0; !result.done && attempt < 12; attempt++)
		result = await advanceUsUniverse(session, env, provider, observedAt);
	assert.equal(result.status, 'complete');
	assert.equal(result.completeCount, 3);
	assert.equal(result.expectedCount, 3);
	for (const split of [false, true]) {
		const requested = calls
			.map((path) => new URL(path, 'https://test.invalid'))
			.filter(
				(url) =>
					url.pathname === '/api/eod-bulk-last-day/US' &&
					(url.searchParams.get('type') === 'splits') === split
			)
			.map((url) => url.searchParams.get('date'));
		assert.deepEqual(requested.sort(), historyDates);
	}
	assert.equal(
		calls.some((path) => /\/api\/(eod|splits)\/(AAAA|BBBB|FUND)/.test(path)),
		false
	);
	const store = new UsUniverseStore(db, history);
	const roster = await store.getRoster(session);
	for (const listing of roster) {
		const capture = await store.readRawCapture(session, listing.symbol, listing.securityId);
		assert.deepEqual(
			capture?.bars.map(({ session }) => session),
			historyDates
		);
		if (listing.symbol === 'AAAA') assert.equal(capture?.splits.length, historyDates.length);
		if (listing.symbol === 'FUND') assert.equal(listing.asset, 'etf');
	}
});

test('bulk daily feed is cached across bounded slices and avoids per-symbol requests', async () => {
	await prepare();
	const calls: string[] = [];
	const env = {
		DB: db,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: masterSecret,
		INSIGHTS_EODHD_MODE: 'bulk',
		INSIGHTS_US_BATCH_SIZE: 1,
		MARKET_EODHD_DAILY_CALL_LIMIT: 1000,
		MARKET_EODHD_MONTHLY_CALL_LIMIT: 1000
	};
	const first = await advanceUsUniverse(session, env, bulkMock(calls), observedAt);
	assert.equal(first.done, false);
	assert.equal(first.shouldContinue, true);
	assert.equal(calls.filter((path) => path.startsWith('/api/exchange-symbol-list/US')).length, 1);
	assert.equal(
		calls.filter(
			(path) => path.includes('/api/eod-bulk-last-day/US') && !path.includes('type=splits')
		).length,
		1
	);
	assert.equal(
		calls.filter(
			(path) => path.includes('/api/eod-bulk-last-day/US') && path.includes('type=splits')
		).length,
		1
	);
	assert.equal(
		calls.filter((path) => path === '/api/eod/AAAA.US' || path === '/api/eod/BBBB.US').length,
		0
	);

	const second = await advanceUsUniverse(session, env, bulkMock(calls), observedAt + 1000);
	assert.equal(second.done, true);
	assert.equal(second.shouldContinue, false);
	assert.equal(calls.filter((path) => path.startsWith('/api/exchange-symbol-list/US')).length, 1);
	assert.equal(calls.filter((path) => path.includes('/api/eod-bulk-last-day/US')).length, 2);
	assert.equal(calls.filter((path) => path.startsWith('/api/eod/USDJPY.FOREX')).length, 1);
	assert.equal(
		calls.some((path) => /^\/api\/(?:eod|splits)\/(?:AAAA|BBBB)\.US$/.test(path)),
		false
	);
	const savedRows = await new UsUniverseStore(db, history).listRecentRows(session);
	assert.deepEqual(
		savedRows.map(({ symbol, high52Week }) => [symbol, high52Week]),
		[
			['AAAA', 101],
			['BBBB', 202]
		]
	);
	assert.equal(await publishCompletedUsUniverse(db, history, session), true);
	const published = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.deepEqual(
		published?.companies.map(({ code, high52Week }) => [code, high52Week]),
		[
			['AAAA', 101],
			['BBBB', 202]
		]
	);

	const captures = await Promise.all(
		['AAAA', 'BBBB'].map((symbol) =>
			new UsUniverseStore(db, history).readRawCapture(session, symbol)
		)
	);
	assert.deepEqual(
		captures.map((capture) => capture?.bars.at(-1)?.close),
		[101, 202]
	);
	assert.deepEqual(captures[0]?.splits, [{ session, priceFactor: 0.5 }]);
	assert.equal((await new UsUniverseStore(db, history).getFx(session))?.rate, 150);
	const actual = await db
		.prepare(
			"SELECT SUM(actual_calls) AS count FROM market_budget_reservations WHERE provider='eodhd'"
		)
		.first<{ count: number }>();
	assert.equal(actual?.count, 202);
});

test('US ETF starts with the shared bulk day and stays out of common-stock publication', async () => {
	await prepare();
	const calls: string[] = [];
	const env = {
		DB: db,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: masterSecret,
		INSIGHTS_EODHD_MODE: 'bulk',
		INSIGHTS_US_BATCH_SIZE: 2,
		MARKET_EODHD_DAILY_CALL_LIMIT: 1000,
		MARKET_EODHD_MONTHLY_CALL_LIMIT: 1000
	};
	await advanceUsUniverse(session, env, bulkMock(calls, true, true), observedAt);
	assert.equal(
		(await advanceUsUniverse(session, env, bulkMock(calls, true, true), observedAt + 1000)).done,
		true
	);
	const store = new UsUniverseStore(db, history);
	const etf = await store.getLatestEtfByIdOrSymbol('FUND');
	assert.equal(etf?.row.etfVenue, 'NYSE Arca');
	assert.equal(etf?.row.bars[0]?.close, 53);
	const detail = await importedInstrumentProfile(db, history, 'US', 'eodhd:US:FUND', 'ja');
	assert.equal(detail?.snapshot.companies[0]?.id, `us:${etf?.row.securityId}`);
	assert.equal(detail?.snapshot.companies[0]?.close, 53);
	assert.equal((await store.readRawCapture(session, 'FUND'))?.from, session);
	assert.equal(calls.filter((path) => path.startsWith('/api/exchange-symbol-list/US')).length, 1);
	assert.equal(calls.filter((path) => path.includes('/api/eod-bulk-last-day/US')).length, 2);
	assert.equal(
		calls.some((path) => /\/api\/(?:eod|splits)\/FUND\.US/.test(path)),
		false
	);
	assert.equal(await publishCompletedUsUniverse(db, history, session), true);
	const published = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.deepEqual(published?.companies.map(({ code }) => code).sort(), ['AAAA', 'BBBB']);
	const next = '2026-12-14';
	const nextCalls: string[] = [];
	await advanceUsUniverse(next, env, bulkMock(nextCalls, true, true, next), observedAt + 2000);
	assert.equal(
		(await advanceUsUniverse(next, env, bulkMock(nextCalls, true, true, next), observedAt + 3000))
			.done,
		true
	);
	const continued = await store.readRawCapture(next, 'FUND');
	assert.equal(continued?.from, session);
	assert.deepEqual(
		continued?.bars.map(({ session }) => session),
		[session, next]
	);
	assert.equal(nextCalls.filter((path) => path.includes('/api/eod-bulk-last-day/US')).length, 2);
	assert.equal(
		nextCalls.some((path) => /\/api\/(?:eod|splits)\/FUND\.US$/.test(path)),
		false
	);
});

test('retries an unpublished Bulk EOD response and preserves its split after publication', async () => {
	await prepare();
	const env = {
		DB: db,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: masterSecret,
		INSIGHTS_EODHD_MODE: 'bulk',
		MARKET_EODHD_DAILY_CALL_LIMIT: 1000,
		MARKET_EODHD_MONTHLY_CALL_LIMIT: 1000
	};
	const calls: string[] = [];
	const early = await advanceUsUniverse(session, env, bulkMock(calls, false), observedAt);
	assert.equal(early.status, 'running');
	assert.equal(early.completeCount, 0);
	assert.equal(await history.get(`insights/us-universe-bulk/${session}.json`), null);

	const ready = await advanceUsUniverse(session, env, bulkMock(calls), observedAt + 600_000);
	assert.equal(ready.status, 'complete');
	const capture = await new UsUniverseStore(db, history).readRawCapture(session, 'AAAA');
	assert.equal(capture?.bars.at(-1)?.session, session);
	assert.deepEqual(capture?.splits, [{ session, priceFactor: 0.5 }]);
});

test('initial ETF history uses ordinary quota, persists splits, and resumes into the next bulk day', async () => {
	await prepare();
	const env = {
		DB: db,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: masterSecret,
		INSIGHTS_EODHD_MODE: 'bulk',
		MARKET_EODHD_DAILY_CALL_LIMIT: 1000,
		MARKET_EODHD_MONTHLY_CALL_LIMIT: 1000
	};
	const from = '2025-12-11';
	const mockCalls: string[] = [];
	const dayMock = bulkMock(mockCalls, true, true);
	const requests: string[] = [];
	let limitUsed = 1000;
	const requestFetch = async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requests.push(url.pathname);
		if (url.pathname === '/api/user')
			return Response.json({
				dailyRateLimit: 1000,
				apiRequests: limitUsed,
				apiRequestsDate: new Date(observedAt).toISOString().slice(0, 10),
				extraLimit: 1000
			});
		if (url.pathname === '/api/exchange-symbol-list/US') return dayMock(input);
		assert.equal(url.searchParams.get('from'), from);
		assert.equal(url.searchParams.get('to'), session);
		if (url.pathname === '/api/eod/FUND.US')
			return Response.json([
				{ date: from, open: 98, high: 102, low: 97, close: 100, volume: 500 },
				{ date: session, open: 52, high: 55, low: 51, close: 53, volume: 1500 }
			]);
		assert.equal(url.pathname, '/api/splits/FUND.US');
		return Response.json([{ date: session, split: '2/1' }]);
	};
	const paused = await advanceUsEtfBackfill(session, env, { requestFetch, now: observedAt });
	assert.equal(paused.status, 'running');
	assert.deepEqual(requests, ['/api/user']);

	limitUsed = 0;
	const completed = await advanceUsEtfBackfill(session, env, { requestFetch, now: observedAt });
	assert.equal(completed.done, true);
	assert.equal(completed.completeCount, 1);
	assert.deepEqual(requests.slice(1), [
		'/api/user',
		'/api/exchange-symbol-list/US',
		'/api/user',
		'/api/eod/FUND.US',
		'/api/splits/FUND.US'
	]);
	await advanceUsEtfBackfill(session, env, { requestFetch, now: observedAt + 1000 });
	assert.equal(requests.length, 6);
	const store = new UsUniverseStore(db, history);
	const fund = await store.getLatestEtfByIdOrSymbol('FUND');
	assert.ok(fund);
	const saved = await store.readHistoricalBars(fund.row.securityId, from, session);
	assert.deepEqual(
		saved.bars.map((bar) => bar.session),
		[from, session]
	);
	assert.deepEqual(saved.splits, [{ session, priceFactor: 0.5 }]);
	assert.equal((await advanceUsUniverse(session, env, dayMock, observedAt + 1000)).done, true);

	const next = '2026-12-14';
	const laterCalls: string[] = [];
	assert.equal(
		(await advanceUsUniverse(next, env, bulkMock(laterCalls, true, true, next), observedAt + 2000))
			.done,
		true
	);
	const daily = await store.readRawCapture(next, 'FUND');
	assert.deepEqual(
		daily?.bars.map((bar) => bar.session),
		[session, next]
	);
	const extended = await store.readHistoricalBars(fund.row.securityId, from, next);
	assert.deepEqual(
		extended.bars.map((bar) => bar.session),
		[from, session, next]
	);
	assert.deepEqual(extended.splits, [{ session, priceFactor: 0.5 }]);
});
