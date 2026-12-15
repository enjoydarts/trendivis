import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketBudget, marketBudgetLimits } from '../../apps/web/src/lib/server/market-budget.ts';
import { runEodhdScanStep } from '../../apps/web/src/lib/server/market-eodhd-scan.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketImportStore;
let budget: MarketBudget;

const now = () => new Date('2026-08-22T02:00:00Z');
const job = {
	id: 'job',
	mode: 'live',
	provider: 'eodhd',
	exchange: 'US',
	sessionDate: '2026-08-21'
} as const;
const step = { symbol: 'AAPL', cursor: null, pages: 0, attempts: 0 };
const listing = [
	{ Code: 'AAPL', Name: 'Apple Inc.', Exchange: 'NASDAQ', Currency: 'USD', Type: 'Common Stock' }
];
const prices = [
	{
		date: job.sessionDate,
		open: 100,
		high: 107,
		low: 98,
		close: 103,
		volume: 12000,
		adjusted_close: 103
	}
];
const mockKey = 'fake-credential';

function mockProvider(
	priceResponse: () => Response = () => Response.json(prices),
	listings = listing
) {
	const calls: URL[] = [];
	let reads = 0;
	return {
		calls,
		get reads() {
			return reads;
		},
		get options() {
			return {
				store,
				budget,
				now,
				vault: {
					read: async (provider: string) => {
						reads++;
						assert.equal(provider, 'eodhd');
						return mockKey;
					}
				},
				fetch: async (url: URL | string | Request, init?: RequestInit) => {
					const requestUrl = new URL(url instanceof Request ? url.url : url);
					calls.push(requestUrl);
					assert.equal(requestUrl.origin, 'https://eodhd.com');
					assert.equal(init?.redirect, 'manual');
					assert.equal(requestUrl.searchParams.get('api_token'), mockKey);
					return requestUrl.pathname.startsWith('/api/exchange-symbol-list/')
						? Response.json(listings)
						: priceResponse();
				}
			};
		}
	};
}

before(async () => {
	db = await runtime.getD1Database('DB');
	store = new MarketImportStore(db, await runtime.getR2Bucket('HISTORY'));
	budget = new MarketBudget(db, marketBudgetLimits({ MARKET_EODHD_DAILY_CALL_LIMIT: 2 }));
	for (const name of [
		'010_market_import',
		'011_market_budgets',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'017_market_budget_policy',
		'018_market_jquants_symbol_index',
		'019_market_combined_history'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_bar_observations'),
		db.prepare('DELETE FROM market_bar_revisions'),
		db.prepare('DELETE FROM market_import_jobs'),
		db.prepare('DELETE FROM market_instruments'),
		db.prepare('DELETE FROM market_budget_reservations')
	]);
});

after(async () => runtime.dispose());

test('acquires one US symbol for one session and reuses the durable result on delivery retry', async () => {
	const provider = mockProvider();
	const success = { status: 'success', cursor: null };
	assert.deepEqual(await runEodhdScanStep(job, step, provider.options), success);
	assert.deepEqual(
		await runEodhdScanStep(job, { ...step, attempts: 1 }, provider.options),
		success
	);
	assert.deepEqual(
		await runEodhdScanStep({ ...job, sessionDate: '2026-08-20' }, step, provider.options),
		{ status: 'failure', errorCode: 'storage_error', retryable: false }
	);
	assert.equal(provider.reads, 1);
	assert.deepEqual(
		provider.calls.map((url) => url.pathname),
		['/api/exchange-symbol-list/US', '/api/eod/AAPL.US']
	);
	assert.equal(provider.calls[0]?.searchParams.get('symbols'), 'AAPL');
	assert.equal(provider.calls[1]?.searchParams.get('from'), job.sessionDate);
	assert.equal(provider.calls[1]?.searchParams.get('to'), job.sessionDate);
	const usage = await budget.status('eodhd', now());
	assert.deepEqual([usage.day.committed, usage.day.reserved], [2, 0]);
	const imports = await store.listImports();
	assert.equal(imports.length, 1);
	assert.equal(imports[0].observedAt, now().toISOString());
	assert.equal(imports[0].requests, 2);
	assert.equal((await store.history('eodhd:US:AAPL'))?.bars[0].availableAt, now().toISOString());
	assert.doesNotMatch(JSON.stringify(imports), /fake-credential/);
});

test('records an empty result and avoids another request on a duplicate delivery', async () => {
	const provider = mockProvider(() => Response.json([]));
	const noData = { status: 'failure', errorCode: 'no_data', retryable: false };
	assert.deepEqual(await runEodhdScanStep(job, step, provider.options), noData);
	assert.deepEqual(await runEodhdScanStep(job, step, provider.options), noData);
	assert.equal(provider.calls.length, 2);
	assert.equal((await store.listImports())[0].received, 0);
	assert.equal(await store.history('eodhd:US:AAPL'), null);
});

test('an unpublished benchmark retries the same trading date the following morning', async () => {
	const indexListing = [
		{ Code: 'GSPC', Name: 'S&P 500', Exchange: 'INDX', Currency: 'USD', Type: 'Index' }
	];
	let published = false;
	let instant = new Date('2026-08-21T20:30:00Z');
	const retryAt = Date.parse('2026-08-22T14:00:00Z');
	const provider = mockProvider(() => Response.json(published ? prices : []), indexListing);
	const indexStep = { ...step, symbol: 'GSPC.INDX' };
	const options = { ...provider.options, now: () => instant, missingBenchmarkRetryAt: retryAt };
	assert.deepEqual(await runEodhdScanStep(job, indexStep, options), {
		status: 'failure',
		errorCode: 'no_data',
		retryable: true,
		retryAfterMs: retryAt - instant.getTime()
	});
	assert.deepEqual(await store.listImports(), []);
	published = true;
	instant = new Date(retryAt);
	assert.deepEqual(await runEodhdScanStep(job, indexStep, options), {
		status: 'success',
		cursor: null
	});
	assert.equal((await store.history('eodhd:INDX:GSPC'))?.bars[0]?.session, job.sessionDate);
	assert.deepEqual(
		provider.calls
			.filter((url) => url.pathname === '/api/eod/GSPC.INDX')
			.map((url) => url.searchParams.get('from')),
		[job.sessionDate, job.sessionDate]
	);
});

test('an operator replay can replace an earlier empty result and reuse the recovered price', async () => {
	const empty = mockProvider(() => Response.json([]));
	const populated = mockProvider();
	const expandedBudget = new MarketBudget(
		db,
		marketBudgetLimits({ MARKET_EODHD_DAILY_CALL_LIMIT: 4 })
	);
	const result = await runEodhdScanStep(job, step, { ...empty.options, budget: expandedBudget });
	assert.deepEqual(result, { status: 'failure', errorCode: 'no_data', retryable: false });
	const success = { status: 'success', cursor: null };
	const options = { ...populated.options, budget: expandedBudget };
	assert.deepEqual(await runEodhdScanStep(job, step, { ...options, generation: 1 }), success);
	assert.deepEqual(await runEodhdScanStep(job, step, { ...options, generation: 2 }), success);
	assert.equal(empty.calls.length, 2);
	assert.equal(populated.calls.length, 2);
	assert.deepEqual(
		(await store.listImports()).map(({ received }) => received),
		[1, 0]
	);
	assert.equal((await store.history('eodhd:US:AAPL'))?.bars.length, 1);
});

for (const [status, errorCode, retryable] of [
	[429, 'rate_limited', true],
	[503, 'http_error', true],
	[403, 'authentication', false],
	[404, 'http_error', false]
] as const) {
	test(`reports only safe outcomes for HTTP ${status}`, async () => {
		const provider = mockProvider(() => new Response(mockKey, { status }));
		assert.deepEqual(await runEodhdScanStep(job, step, provider.options), {
			status: 'failure',
			errorCode,
			retryable
		});
		assert.deepEqual(await store.listImports(), []);
		assert.equal((await budget.status('eodhd', now())).day.committed, 2);
	});
}

test('a transport failure is retryable and settles only attempted requests', async () => {
	const provider = mockProvider();
	const options = provider.options;
	const result = await runEodhdScanStep(job, step, {
		...options,
		fetch: async () => {
			throw new TypeError(mockKey);
		}
	});
	assert.deepEqual(result, { status: 'failure', errorCode: 'transport_error', retryable: true });
	const { day } = await budget.status('eodhd', now());
	assert.deepEqual([day.committed, day.reserved], [1, 0]);
	assert.deepEqual(await store.listImports(), []);
});

test('the shared provider budget, missing credential and fixture guard prevent calls', async () => {
	const provider = mockProvider();
	const options = provider.options;
	assert.deepEqual(await runEodhdScanStep({ ...job, mode: 'fixture' }, step, options), {
		status: 'failure',
		errorCode: 'invalid_request',
		retryable: false
	});
	assert.equal(provider.reads, 0);
	assert.deepEqual(
		await runEodhdScanStep(job, step, { ...options, vault: { read: async () => null } }),
		{ status: 'failure', errorCode: 'not_configured', retryable: false }
	);
	const manual = await budget.reserve('eodhd', 1, now());
	assert.ok(manual);
	await budget.settle(manual, 1);
	assert.deepEqual(await runEodhdScanStep(job, step, options), {
		status: 'deferred',
		availableAt: Date.parse((await budget.status('eodhd', now())).day.resetsAt)
	});
	assert.equal(provider.calls.length, 0);
});
