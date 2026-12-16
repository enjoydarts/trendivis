import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import { publishLatestUsInsights } from '../../apps/web/src/lib/server/insights/us-api-publish.ts';
import { publishFreeUsInsights } from '../../apps/web/src/lib/server/insights/us-free-publish.ts';
import { collectUsdJpy, readUsdJpy } from '../../apps/web/src/lib/server/insights/usd-jpy.ts';
import { advanceUsUniverse } from '../../apps/web/src/lib/server/insights/us-universe-runner.ts';
import { UsUniverseStore } from '../../apps/web/src/lib/server/insights/us-universe-store.ts';
import { loadMarketVaultKey, MarketVault } from '../../apps/web/src/lib/server/market-vault.ts';
import { MarketBudget } from '../../apps/web/src/lib/server/market-budget.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const masterSecret = Buffer.alloc(32, 0xfb).toString('base64');
const session = '2026-12-11';
const previousSession = '2026-12-10';
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;
let vault: MarketVault;

before(async () => {
	db = await runtime.getD1Database('DB');
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const migration of [
		'008_passkeys.sql',
		'009_market_credentials.sql',
		'010_market_import.sql',
		'011_market_budgets.sql',
		'012_market_watchlist.sql',
		'017_market_budget_policy.sql',
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql',
		'064_insights_us_api_attempts.sql',
		'065_insights_us_universe.sql',
		'088_us_universe_claim_queue.sql',
		'077_insights_us_etfs.sql',
		'078_us_etf_backfill.sql',
		'079_insights_us_universe_recent_batches.sql',
		'087_latest_usd_jpy.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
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

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM insights_latest_usd_jpy'),
		db.prepare('DELETE FROM insights_latest_snapshots'),
		db.prepare('DELETE FROM insights_snapshots'),
		db.prepare('DELETE FROM insights_us_api_attempts'),
		db.prepare('DELETE FROM insights_us_universe_jobs'),
		db.prepare('DELETE FROM market_budget_reservations'),
		db.prepare('DELETE FROM market_budget_policies'),
		db.prepare('DELETE FROM market_watchlist'),
		db.prepare('DELETE FROM market_instruments'),
		db.prepare('DELETE FROM market_credentials'),
		db.prepare('DELETE FROM passkey_sessions')
	]);
	const page = await history.list({ prefix: 'private/insights/', limit: 1000 });
	if (page.objects.length) await history.delete(page.objects.map(({ key }) => key));
});

after(async () => runtime.dispose());

async function configureVault() {
	const issuedAt = Date.now();
	const tokenHash = randomBytes(32).toString('base64url');
	await db
		.prepare(
			`INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at)
		VALUES (?, 'fixture', ?, ?)`
		)
		.bind(tokenHash, issuedAt, issuedAt + 60 * 60 * 1000)
		.run();
	await vault.save('eodhd', 'synthetic-eodhd-key', { tokenHash, issuedAt });
}

test('collects USD/JPY outside US stock hours and preserves the newest quote across slots', async () => {
	await configureVault();
	const budget = new MarketBudget(db);
	await budget.setPolicy('eodhd', { daily: 3, monthly: 3 });
	const env = { DB: db, MARKET_DATA_VAULT_KEY: masterSecret };
	const at = Date.parse('2026-12-13T23:00:00Z');
	let timestamp = at - 60_000;
	let rate = 161.805;
	let calls = 0;
	const requestFetch = async (input: RequestInfo | URL) => {
		assert.equal(new URL(String(input)).pathname, '/api/real-time/USDJPY.FOREX');
		calls++;
		return Response.json({ code: 'USDJPY.FOREX', close: rate, timestamp: timestamp / 1000 });
	};
	const collect = (now: number) => collectUsdJpy(env, now, { now, requestFetch });
	assert.equal(await collect(at - 2 * 60 * 60_000), false);
	assert.equal(await readUsdJpy(db), null);
	const results = await Promise.all([collect(at), collect(at)]);
	assert.equal(results.filter(Boolean).length, 1);
	assert.equal(calls, 1);
	assert.deepEqual(await readUsdJpy(db), { rate, quoteTimestamp: timestamp, observedAt: at });

	rate = 162;
	timestamp -= 60_000;
	assert.equal(await collect(at + 5 * 60_000), false);
	assert.equal((await readUsdJpy(db))?.rate, 161.805);

	timestamp = at + 9 * 60_000;
	assert.equal(await collect(at + 10 * 60_000), true);
	assert.deepEqual(await readUsdJpy(db), {
		rate,
		quoteTimestamp: timestamp,
		observedAt: at + 10 * 60_000
	});
	assert.equal(await collect(at + 15 * 60_000), false);
	assert.equal(calls, 3);
	assert.equal((await budget.status('eodhd', new Date(at))).day.committed, 3);
});

function mockFetch(calls: string[]) {
	return async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url.pathname + url.search);
		if (url.pathname === '/api/exchange-symbol-list/US') {
			return Response.json([
				{
					Code: 'ABCD',
					Name: 'Example Corp',
					Exchange: 'NYSE',
					Currency: 'USD',
					Type: 'Common Stock'
				},
				{
					Code: 'OTC1',
					Name: 'OTC Example',
					Exchange: 'OTC',
					Currency: 'USD',
					Type: 'Common Stock'
				}
			]);
		}
		if (url.pathname === '/api/eod-bulk-last-day/US' && url.searchParams.get('type') === 'splits') {
			return Response.json([{ code: 'ABCD', date: session, split: '2/1' }]);
		}
		if (url.pathname === '/api/eod-bulk-last-day/US') {
			const date = url.searchParams.get('date');
			const close = date === session ? 100 : 50;
			return new Response(
				`Code,Ex,Date,Open,High,Low,Close,Adjusted_close,Volume\nABCD,NYSE,${date},${close},${close},${close},${close},${close},1000\n`,
				{ headers: { 'content-type': 'text/csv' } }
			);
		}
		if (url.pathname === '/api/eod/USDJPY.FOREX') {
			return Response.json([{ date: session, close: 149.5 }]);
		}
		return new Response('unexpected request', { status: 404 });
	};
}

test('requires a saved budget policy before making requests', async () => {
	await configureVault();
	const calls: string[] = [];
	assert.equal(
		await publishLatestUsInsights(
			{ DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret },
			session,
			mockFetch(calls)
		),
		false
	);
	assert.equal(calls.length, 0);
	const usage = await db
		.prepare('SELECT count(*) AS count FROM market_budget_reservations')
		.first<{ count: number }>();
	assert.equal(usage?.count, 0);
});

test('reserves weighted calls, publishes current/prior prices and FX, and skips later requests', async () => {
	await configureVault();
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 302, 302)"
		)
		.run();
	const calls: string[] = [];
	const env = { DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret };
	assert.equal(await publishLatestUsInsights(env, session, mockFetch(calls)), true);
	assert.equal(calls.length, 5);
	assert.ok(calls.some((call) => call.includes(`date=${previousSession}`)));
	const summary = await new InsightsSnapshotStore(db, history).getLatestSummary('US');
	assert.equal(summary?.session, session);
	const snapshot = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.equal(snapshot?.scope, 'imported');
	assert.equal(snapshot?.companies.length, 1);
	assert.equal(snapshot?.companies[0].close, 100);
	assert.equal(snapshot?.companies[0].previousAdjustedClose, 25);
	assert.equal(snapshot?.fx?.rate, 149.5);
	const status = await db
		.prepare("SELECT actual_calls FROM market_budget_reservations WHERE provider = 'eodhd'")
		.first<{ actual_calls: number }>();
	assert.equal(status?.actual_calls, 302);
	assert.equal(await publishLatestUsInsights(env, session, mockFetch(calls)), false);
	assert.equal(calls.length, 5);
});

function freeMockFetch(calls: string[], providerCalls: number, extraLimit = 0) {
	return async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url.pathname + url.search);
		if (url.pathname === '/api/user') {
			return Response.json({
				dailyRateLimit: 20,
				apiRequests: providerCalls,
				apiRequestsDate: new Date().toISOString().slice(0, 10),
				extraLimit
			});
		}
		if (url.pathname === '/api/exchange-symbol-list/US') {
			return Response.json([
				{
					Code: 'CMG',
					Name: 'Chipotle Mexican Grill',
					Exchange: 'Nasdaq',
					Currency: 'USD',
					Type: 'Common Stock'
				}
			]);
		}
		if (url.pathname === '/api/eod/CMG.US') {
			return Response.json([{ date: session, close: 275, volume: 1_000_000 }]);
		}
		if (url.pathname === '/api/splits/CMG.US') return Response.json([]);
		if (url.pathname === '/api/eod/USDJPY.FOREX')
			return Response.json([{ date: session, close: 149.5 }]);
		return new Response('unexpected request', { status: 404 });
	};
}

test('free path confirms a watchlist symbol and publishes exact-date history, splits and FX', async () => {
	await configureVault();
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 20, 600)"
		)
		.run();
	await db
		.prepare("INSERT INTO market_watchlist (provider, symbol, enabled) VALUES ('eodhd', 'CMG', 1)")
		.run();
	const calls: string[] = [];
	const env = { DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret };
	assert.equal(await publishFreeUsInsights(env, session, freeMockFetch(calls, 0)), true);
	assert.deepEqual(
		calls.map((call) => new URL(`https://eodhd.com${call}`).pathname),
		[
			'/api/user',
			'/api/exchange-symbol-list/US',
			'/api/eod/CMG.US',
			'/api/splits/CMG.US',
			'/api/eod/USDJPY.FOREX'
		]
	);
	const snapshot = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.equal(snapshot?.session, session);
	assert.equal(snapshot?.scope, 'imported');
	assert.equal(snapshot?.companies.length, 1);
	assert.equal(snapshot?.companies[0].code, 'CMG');
	assert.equal(snapshot?.companies[0].close, 275);
	assert.equal(snapshot?.fx?.rate, 149.5);
	const usage = await db
		.prepare("SELECT actual_calls FROM market_budget_reservations WHERE provider = 'eodhd'")
		.first<{ actual_calls: number }>();
	assert.equal(usage?.actual_calls, 4);
	const result = await publishFreeUsInsights(env, session, freeMockFetch(calls, 0));
	assert.equal(result, false);
	assert.equal(calls.length, 5);
});

test('free path at provider allowance sends only the zero-cost usage lookup', async () => {
	await configureVault();
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 20, 600)"
		)
		.run();
	const calls: string[] = [];
	assert.equal(
		await publishFreeUsInsights(
			{ DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret },
			session,
			freeMockFetch(calls, 20)
		),
		false
	);
	assert.equal(calls.length, 1);
	assert.ok(calls[0]?.startsWith('/api/user?'));
	const usage = await db
		.prepare("SELECT actual_calls FROM market_budget_reservations WHERE provider = 'eodhd'")
		.first<{ actual_calls: number }>();
	assert.equal(usage?.actual_calls, 0);
	const budget = await db
		.prepare(
			"SELECT SUM(actual_calls) AS committed, SUM(CASE WHEN actual_calls IS NULL THEN reserved_calls ELSE 0 END) AS reserved FROM market_budget_reservations WHERE provider = 'eodhd'"
		)
		.first<{ committed: number; reserved: number }>();
	assert.equal(budget?.committed, 0);
	assert.equal(budget?.reserved, 0);
});

test('free path spends purchased extra allowance on more than nine watchlist symbols', async () => {
	await configureVault();
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 50, 600)"
		)
		.run();
	const symbols = ['AAPL', 'MSFT', 'NVDA', 'KO', 'AMZN', 'GOOGL', 'META', 'JPM', 'WMT', 'COST'];
	await db.batch(
		symbols.map((symbol) =>
			db
				.prepare("INSERT INTO market_watchlist (provider, symbol, enabled) VALUES ('eodhd', ?, 1)")
				.bind(symbol)
		)
	);
	const calls: string[] = [];
	const fetcher = async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url.pathname + url.search);
		if (url.pathname === '/api/user')
			return Response.json({
				dailyRateLimit: 20,
				apiRequests: 20,
				apiRequestsDate: new Date().toISOString().slice(0, 10),
				extraLimit: 25
			});
		if (url.pathname === '/api/exchange-symbol-list/US')
			return Response.json(
				symbols.map((Code) => ({
					Code,
					Name: `${Code} Inc.`,
					Exchange: 'Nasdaq',
					Currency: 'USD',
					Type: 'Common Stock'
				}))
			);
		const match = url.pathname.match(/^\/api\/(?:eod|splits)\/([A-Z]+)\.US$/);
		if (match && url.pathname.startsWith('/api/eod/'))
			return Response.json([{ date: session, close: 100, volume: 1000 }]);
		if (match) return Response.json([]);
		if (url.pathname === '/api/eod/USDJPY.FOREX')
			return Response.json([{ date: session, close: 149.5 }]);
		return new Response('unexpected request', { status: 404 });
	};
	assert.equal(
		await publishFreeUsInsights(
			{ DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret },
			session,
			fetcher
		),
		true
	);
	const snapshot = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.equal(snapshot?.companies.length, 10);
	const usage = await db
		.prepare("SELECT actual_calls FROM market_budget_reservations WHERE provider = 'eodhd'")
		.first<{ actual_calls: number }>();
	assert.equal(usage?.actual_calls, 22);
});

test('universe daily refresh reuses saved splits and fetches one quote range per unchanged symbol', async () => {
	await configureVault();
	await db
		.prepare(
			"INSERT INTO market_budget_policies (provider, daily_limit, monthly_limit) VALUES ('eodhd', 20, 600)"
		)
		.run();
	const store = new UsUniverseStore(db, history);
	const identity = 'ABCD.NYSE';
	await store.ensureJob(
		previousSession,
		[{ symbol: 'ABCD', name: 'Example Corp', venue: 'NYSE', identity, securityId: identity }],
		`${previousSession}T22:00:00.000Z`
	);
	assert.equal((await store.claimNext(previousSession, 'seed'))?.symbol, 'ABCD');
	const cached = {
		symbol: 'ABCD',
		from: '2025-12-10',
		to: previousSession,
		bars: [{ session: previousSession, close: 100, volume: 500 }],
		splits: []
	};
	await store.completeSymbol(previousSession, 'seed', 'ABCD', {
		recentRows: { bars: [{ date: previousSession, close: 100, volume: 500 }], splits: [] },
		rawBytes: new TextEncoder().encode(JSON.stringify(cached)),
		hasData: true
	});
	assert.equal(await store.readRawCapture(previousSession, 'ABCD', 'other-identity'), null);
	const calls: string[] = [];
	const fetcher: typeof fetch = async (input) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push(url.pathname);
		if (url.pathname === '/api/user')
			return Response.json({
				dailyRateLimit: 20,
				apiRequests: 0,
				apiRequestsDate: new Date().toISOString().slice(0, 10)
			});
		if (url.pathname === '/api/exchange-symbol-list/US')
			return Response.json([
				{
					Code: 'ABCD',
					Name: 'Example Corp',
					Exchange: 'NYSE',
					Currency: 'USD',
					Type: 'Common Stock'
				}
			]);
		if (url.pathname === '/api/eod/ABCD.US') {
			assert.equal(url.searchParams.get('from'), previousSession);
			assert.equal(url.searchParams.get('to'), session);
			return Response.json([
				{ date: previousSession, close: 100, adjusted_close: 75, volume: 500 },
				{ date: session, close: 104, adjusted_close: 78, volume: 600 }
			]);
		}
		if (url.pathname === '/api/eod/USDJPY.FOREX')
			return Response.json([{ date: session, close: 150 }]);
		throw new Error('Unexpected provider request');
	};
	const result = await advanceUsUniverse(
		session,
		{ DB: db, HISTORY: history, MARKET_DATA_VAULT_KEY: masterSecret },
		fetcher
	);
	assert.equal(result.done, true);
	assert.deepEqual(calls, [
		'/api/user',
		'/api/exchange-symbol-list/US',
		'/api/eod/ABCD.US',
		'/api/eod/USDJPY.FOREX'
	]);
	assert.deepEqual(
		(await store.readRawCapture(session, 'ABCD', identity))?.bars.map(
			({ session: date, close }) => [date, close]
		),
		[
			[previousSession, 100],
			[session, 104]
		]
	);
	const spent = await db
		.prepare(
			"SELECT SUM(actual_calls) AS total FROM market_budget_reservations WHERE provider='eodhd'"
		)
		.first<{ total: number }>();
	assert.equal(spent?.total, 3);
});
