import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketBudget, marketBudgetLimits } from '../../apps/web/src/lib/server/market-budget.ts';
import { postMarketConnection } from '../../apps/web/src/lib/server/market-connection.ts';
import { postMarketImport } from '../../apps/web/src/lib/server/market-import.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let budget: MarketBudget;
const utc = (value: string) => new Date(value);
const jan30 = utc('2026-01-30T23:10:00.000Z');
const jan31 = utc('2026-01-31T23:10:00.000Z');
const feb01 = utc('2026-02-01T00:00:00.000Z');
const limits = marketBudgetLimits({
	MARKET_EODHD_DAILY_CALL_LIMIT: '5',
	MARKET_EODHD_MONTHLY_CALL_LIMIT: '8'
});

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of ['011_market_budgets.sql', '017_market_budget_policy.sql']) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	budget = new MarketBudget(db, limits);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_budget_reservations'),
		db.prepare('DELETE FROM market_budget_policies')
	]);
});

after(async () => runtime.dispose());

test('the owner can set stricter limits and disable a provider with a zero limit', async () => {
	const defaults = new MarketBudget(db);
	const eodhd = await defaults.status('eodhd', jan30);
	const jquants = await defaults.status('jquants', jan30);
	assert.deepEqual([eodhd.day.limit, eodhd.month.limit], [20, 600]);
	assert.deepEqual([jquants.day.limit, jquants.month.limit], [100, 3000]);

	const disabled = new MarketBudget(
		db,
		marketBudgetLimits({
			MARKET_JQUANTS_DAILY_CALL_LIMIT: 0,
			MARKET_JQUANTS_MONTHLY_CALL_LIMIT: '0',
			MARKET_EODHD_DAILY_CALL_LIMIT: 'invalid'
		})
	);
	assert.equal(await disabled.reserve('jquants', 1, jan30), null);
	assert.equal(await disabled.reserve('eodhd', 1, jan30), null);
});

test('manual and automatic callers use the same saved caps despite different defaults', async () => {
	const automatic = new MarketBudget(
		db,
		marketBudgetLimits({ MARKET_EODHD_DAILY_CALL_LIMIT: 30, MARKET_EODHD_MONTHLY_CALL_LIMIT: 40 }),
		{ requirePolicy: true }
	);
	await budget.setPolicy('eodhd', { daily: 3, monthly: 4 });
	assert.deepEqual(await automatic.policy('eodhd'), { daily: 3, monthly: 4 });
	assert.equal(await automatic.policy('jquants'), null);
	const [manualReservation, automaticReservation] = await Promise.all([
		budget.reserve('eodhd', 2, jan30),
		automatic.reserve('eodhd', 2, jan30)
	]);
	assert.equal(Number(manualReservation !== null) + Number(automaticReservation !== null), 1);
	const status = await budget.status('eodhd', jan30);
	assert.deepEqual(await automatic.status('eodhd', jan30), status);
	assert.partialDeepStrictEqual(status, {
		day: { limit: 3, reserved: 2, remaining: 1 },
		month: { limit: 4, reserved: 2, remaining: 2 }
	});
	assert.equal(await automatic.reserve('eodhd', 3, jan31), null);
	assert.ok(await automatic.reserve('eodhd', 2, jan31));
});

test('requirePolicy blocks automatic callers until the installation has saved a cap', async () => {
	const automatic = new MarketBudget(db, limits, { requirePolicy: true });
	assert.equal(await automatic.reserve('eodhd', 1, jan30), null);
	assert.partialDeepStrictEqual(await automatic.status('eodhd', jan30), {
		day: { limit: 0, remaining: 0 },
		month: { limit: 0, remaining: 0 }
	});
	assert.ok(await budget.reserve('eodhd', 1, jan30));
});

test('a saved zero takes effect immediately and preserves the usage already recorded', async () => {
	await budget.setPolicy('eodhd', { daily: 7, monthly: 10 });
	const reservation = await budget.reserve('eodhd', 6, jan30);
	assert.ok(reservation);
	await budget.setPolicy('eodhd', { daily: 10, monthly: 0 });
	assert.equal(await budget.reserve('eodhd', 1, jan31), null);
	await budget.settle(reservation, 4);
	assert.partialDeepStrictEqual(await budget.status('eodhd', jan31), {
		day: { limit: 10, remaining: 10 },
		month: { limit: 0, committed: 4, reserved: 0, remaining: 0 }
	});
});

test('an invalid budget update preserves the saved cap', async () => {
	await budget.setPolicy('eodhd', { daily: 3, monthly: 4 });
	await assert.rejects(budget.setPolicy('eodhd', { daily: -1, monthly: 10 }), RangeError);
	await assert.rejects(budget.setPolicy('eodhd', { daily: 10, monthly: 1.5 }), RangeError);
	await assert.rejects(
		budget.setPolicy('eodhd', { daily: 10, monthly: Number.MAX_SAFE_INTEGER + 1 }),
		RangeError
	);
	assert.deepEqual(await budget.policy('eodhd'), { daily: 3, monthly: 4 });
});

test('concurrent reservations charge their cap before calls are made', async () => {
	const reservations = await Promise.all(
		Array.from({ length: 12 }, () => new MarketBudget(db, limits).reserve('eodhd', 2, jan30))
	);
	assert.equal(reservations.filter(Boolean).length, 2);
	assert.deepEqual(await budget.status('eodhd', jan30), {
		provider: 'eodhd',
		day: {
			limit: 5,
			committed: 0,
			reserved: 4,
			remaining: 1,
			resetsAt: '2026-01-31T00:00:00.000Z'
		},
		month: {
			limit: 8,
			committed: 0,
			reserved: 4,
			remaining: 4,
			resetsAt: '2026-02-01T00:00:00.000Z'
		}
	});
	assert.ok(await budget.reserve('jquants', 6, jan30));
});

test('the monthly cap carries over to the next UTC day and resets in the next month', async () => {
	assert.ok(await budget.reserve('eodhd', 5, jan30));
	assert.equal(await budget.reserve('eodhd', 1, jan30), null);
	assert.equal(await budget.reserve('eodhd', 4, jan31), null);
	assert.ok(await budget.reserve('eodhd', 3, jan31));
	assert.equal(await budget.reserve('eodhd', 1, jan31), null);
	assert.ok(await budget.reserve('eodhd', 5, feb01));
});

test('settlement after midnight reconciles the original UTC period and supports exact retries', async () => {
	const reservation = await budget.reserve('eodhd', 5, jan31);
	assert.ok(reservation);
	assert.ok(await budget.reserve('eodhd', 2, feb01));
	await Promise.all([budget.settle(reservation, 2), budget.settle(reservation, 2)]);
	const january = await budget.status('eodhd', jan31);
	assert.deepEqual([january.day.reserved, january.day.committed, january.day.remaining], [0, 2, 3]);
	const february = await budget.status('eodhd', feb01);
	assert.deepEqual([february.month.reserved, february.month.committed], [2, 0]);
	await assert.rejects(budget.settle(reservation, 3));
	assert.ok(await budget.reserve('eodhd', 3, jan31));
});

test('zero returns all reserved calls and an excessive settlement preserves the original charge', async () => {
	const reservation = await budget.reserve('eodhd', 5, jan30);
	assert.ok(reservation);
	await assert.rejects(budget.settle(reservation, 6), RangeError);
	await assert.rejects(budget.settle(reservation, -1), RangeError);
	assert.equal(await budget.reserve('eodhd', 1, jan30), null);
	await budget.settle(reservation, 0);
	await budget.settle(reservation, 0);
	assert.ok(await budget.reserve('eodhd', 5, jan30));
});

const authOrigin = new URL('https://trendivis.example.test');
const owner = {
	authOrigin,
	passkeySession: { tokenHash: 'synthetic-budget-session', issuedAt: Date.now() },
	vault: {
		read: async () => 'synthetic-credential',
		save: async () => assert.fail('Unexpected credential write'),
		remove: async () => assert.fail('Unexpected credential removal')
	}
};
const payload = { provider: 'eodhd', symbol: 'AAPL.US', from: '2026-08-19', to: '2026-08-19' };
const importStore: NonNullable<Parameters<typeof postMarketImport>[1]['store']> = {
	save: async ({ instrument, from, to, requests, observedAt, bars }) => ({
		id: 'example-import',
		instrument,
		from,
		to,
		requests,
		observedAt,
		received: bars.length,
		stored: bars.length,
		duplicates: 0
	})
};

function apiRequest(endpoint: 'import' | 'connection', body: unknown) {
	return new Request(new URL(`/api/v1/market-${endpoint}`, authOrigin), {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: authOrigin.origin },
		body: JSON.stringify(body)
	});
}

const eodhdListing = () =>
	Response.json([
		{ Code: 'AAPL', Name: 'Apple Inc', Exchange: 'NASDAQ', Currency: 'USD', Type: 'Common Stock' }
	]);

const successfulFetch: typeof fetch = async (input) =>
	new URL(String(input)).pathname.endsWith('/US') ? eodhdListing() : Response.json([]);

const noProviderFetch: typeof fetch = async () => assert.fail('The provider should not be called');

test('a connection check and a failed import share the same budget and settle only attempted calls', async ({
	mock
}) => {
	mock.timers.enable({ apis: ['Date'], now: jan30 });
	const connection = await postMarketConnection(
		apiRequest('connection', { ...payload, action: 'check', maxCalls: 5 }),
		{ ...owner, budget },
		successfulFetch
	);
	assert.equal(connection.status, 200);
	assert.partialDeepStrictEqual((await budget.status('eodhd')).day, { committed: 2, reserved: 0 });

	const failedImport = await postMarketImport(
		apiRequest('import', payload),
		{ ...owner, budget, store: importStore },
		async () => new Response(null, { status: 401 })
	);
	assert.equal(failedImport.status, 502);
	assert.partialDeepStrictEqual(await failedImport.json(), {
		error: { code: 'provider_authentication' }
	});
	assert.partialDeepStrictEqual((await budget.status('eodhd')).day, { committed: 3, reserved: 0 });

	const deniedImport = await postMarketImport(
		apiRequest('import', { ...payload, maxCalls: 3 }),
		{ ...owner, budget, store: importStore },
		noProviderFetch
	);
	assert.equal(deniedImport.status, 429);
	assert.partialDeepStrictEqual(await deniedImport.json(), {
		error: { code: 'market_budget_exhausted' }
	});
});

test('a completed import consumes the connection check allowance for the same provider', async ({
	mock
}) => {
	mock.timers.enable({ apis: ['Date'], now: jan30 });
	const twoCalls = new MarketBudget(db, marketBudgetLimits({ MARKET_EODHD_DAILY_CALL_LIMIT: 2 }));
	const imported = await postMarketImport(
		apiRequest('import', payload),
		{ ...owner, budget: twoCalls, store: importStore },
		successfulFetch
	);
	assert.equal(imported.status, 200);
	const deniedCheck = await postMarketConnection(
		apiRequest('connection', { ...payload, action: 'check' }),
		{ ...owner, budget: twoCalls },
		noProviderFetch
	);
	assert.equal(deniedCheck.status, 429);
	assert.partialDeepStrictEqual(await deniedCheck.json(), {
		error: { code: 'market_budget_exhausted' }
	});
});

test('a provider call cannot start after the day on its reservation', async ({ mock }) => {
	mock.timers.enable({ apis: ['Date'], now: jan31 });
	let attempts = 0;
	const response = await postMarketConnection(
		apiRequest('connection', { ...payload, action: 'check' }),
		{ ...owner, budget },
		async () => {
			attempts++;
			mock.timers.setTime(feb01.getTime());
			return eodhdListing();
		}
	);
	assert.equal(attempts, 1);
	assert.equal(response.status, 429);
	assert.partialDeepStrictEqual(await response.json(), {
		error: { code: 'market_budget_exhausted' }
	});
	assert.partialDeepStrictEqual((await budget.status('eodhd', jan31)).day, {
		committed: 1,
		reserved: 0
	});
	assert.partialDeepStrictEqual((await budget.status('eodhd', feb01)).day, {
		committed: 0,
		reserved: 0
	});
});

test('a budget storage failure returns a sanitized service error and preserves unsettled capacity', async ({
	mock
}) => {
	mock.timers.enable({ apis: ['Date'], now: jan30 });
	const failedSettle = {
		reserve: budget.reserve.bind(budget),
		settle: async () => {
			throw new Error('synthetic-private-storage-error');
		}
	};
	const response = await postMarketConnection(
		apiRequest('connection', { ...payload, action: 'check', maxCalls: 5 }),
		{ ...owner, budget: failedSettle },
		successfulFetch
	);
	assert.equal(response.status, 503);
	const body = await response.text();
	assert.partialDeepStrictEqual(JSON.parse(body), { error: { code: 'market_budget_unavailable' } });
	assert.doesNotMatch(body, /synthetic-private-storage-error/);
	assert.partialDeepStrictEqual((await budget.status('eodhd')).day, { committed: 0, reserved: 5 });

	const unavailableImport = await postMarketImport(
		apiRequest('import', payload),
		{ ...owner, budget: null, store: importStore },
		noProviderFetch
	);
	assert.equal(unavailableImport.status, 503);
	assert.partialDeepStrictEqual(await unavailableImport.json(), {
		error: { code: 'market_budget_unavailable' }
	});
});
