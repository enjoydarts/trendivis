import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { runBudgetedMarketRequest } from '../../apps/web/src/lib/server/market-budget-request.ts';
import { MarketBudget } from '../../apps/web/src/lib/server/market-budget.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
const timestamp = Date.parse('2026-12-07T03:00:00Z');
const now = () => new Date(timestamp);

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of ['011_market_budgets.sql', '017_market_budget_policy.sql']) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((s) => s.trim())
				.map((s) => db.prepare(s))
		);
	}
	await db
		.prepare(
			`CREATE TABLE market_jquants_request_slots (
		id INTEGER PRIMARY KEY, acquired_at INTEGER NOT NULL CHECK (acquired_at >= 0)
	) STRICT`
		)
		.run();
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_budget_reservations'),
		db.prepare('DELETE FROM market_budget_policies'),
		db.prepare('DELETE FROM market_jquants_request_slots')
	]);
});

after(() => runtime.dispose());

test('parallel historical reservations can use only the budget remaining after daily headroom', async () => {
	const daily = new MarketBudget(db);
	const backfill = new MarketBudget(db, undefined, {
		requirePolicy: true,
		jquantsHeadroom: { daily: 2, monthly: 5 }
	});
	await daily.setPolicy('jquants', { daily: 4, monthly: 9 });
	const history = await Promise.all(
		Array.from({ length: 3 }, () => backfill.reserve('jquants', 1, now()))
	);
	assert.equal(history.filter(Boolean).length, 2);
	assert.equal((await backfill.status('jquants', now())).day.remaining, 0);
	assert.ok(await daily.reserve('jquants', 2, now()));
	assert.equal(await daily.reserve('jquants', 1, now()), null);
});

test('scheduled and manual requests share an atomic sliding provider window', async () => {
	const daily = new MarketBudget(db, undefined, { jquantsRequestsPerMinute: 2 });
	const history = new MarketBudget(db, undefined, { jquantsRequestsPerMinute: 2 });
	let calls = 0;
	const fetchPrice: typeof fetch = async () => {
		calls++;
		return new Response('fixture', { status: 200 });
	};
	const invoke = async (budget: MarketBudget, when = now) => {
		return runBudgetedMarketRequest(
			budget,
			{ provider: 'jquants', maxCalls: 1 },
			fetchPrice,
			(fetch) => fetch('https://provider.example.test/prices'),
			when
		);
	};
	const outcomes = await Promise.all([invoke(daily), invoke(history), invoke(daily)]);
	assert.deepEqual(outcomes.map((res) => res.status).sort(), [200, 200, 429]);
	assert.equal(calls, 2);
	assert.ok(outcomes.find(({ status }) => status === 429)?.headers.get('retry-after'));
	assert.equal((await invoke(history, () => new Date(timestamp + 59_999))).status, 429);
	assert.equal((await invoke(history, () => new Date(timestamp + 60_000))).status, 200);
	assert.equal(calls, 3);
});
