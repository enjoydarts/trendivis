import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketBudget } from '../../apps/web/src/lib/server/market-budget.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { runJQuantsScanStep } from '../../apps/web/src/lib/server/market-jquants-scan.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['PAGES']
});
const job = {
	id: 'jp-live',
	mode: 'live',
	provider: 'jquants',
	exchange: 'JP',
	sessionDate: '2026-05-12'
} as const;
const scope = { jobId: job.id, sessionDate: job.sessionDate };
const leaseToken = 'active-lease';
const master = { symbol: '@master', cursor: null, pages: 0, attempts: 0 };
const prices = { ...master, symbol: '@prices' };
const mockKey = 'fake-credential';
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketJQuantsPageStore;
let budget: MarketBudget;
let ms: number;
const now = () => new Date(ms);

before(async () => {
	db = await runtime.getD1Database('DB');
	const bucket = await runtime.getR2Bucket('PAGES');
	store = new MarketJQuantsPageStore(db, bucket, { now: () => ms });
	budget = new MarketBudget(db, undefined, { requirePolicy: true });
	for (const name of [
		'011_market_budgets',
		'014_market_daily_scans',
		'016_market_jquants_pages',
		'017_market_budget_policy',
		'018_market_jquants_symbol_index',
		'080_market_jquants_compact_master'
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
	ms = Date.parse('2026-05-12T10:00:00.000Z');
	await db.batch([
		db.prepare('DELETE FROM market_daily_scans'),
		db.prepare('DELETE FROM market_budget_reservations'),
		db.prepare('DELETE FROM market_budget_policies'),
		db
			.prepare(
				`INSERT INTO market_daily_scans
			(id, mode, provider, exchange, session_date, status, available_at, lease_token)
			VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?)`
			)
			.bind(job.id, job.sessionDate, ms + 5 * 60_000, leaseToken)
	]);
	await budget.setPolicy('jquants', { daily: 10, monthly: 100 });
});

after(async () => runtime.dispose());

function mockProvider(respond: (url: URL) => Response = () => Response.json({ data: [] })) {
	const requests: { url: URL; apiKey: string | null; redirect?: RequestRedirect }[] = [];
	const options = {
		store,
		budget,
		now,
		vault: { read: async () => mockKey },
		fetch: async (input: URL | Request | string, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : input);
			requests.push({
				url,
				apiKey: new Headers(init?.headers).get('x-api-key'),
				redirect: init?.redirect
			});
			ms += 1_000;
			return respond(url);
		}
	};
	return { requests, options };
}

test('persists one private dated J-Quants page per step and recovers its cursor from D1', async () => {
	const untraded = {
		Date: job.sessionDate,
		Code: '45670',
		O: null,
		H: null,
		L: null,
		C: null,
		Vo: null,
		Va: null
	};
	const provider = mockProvider((url) => {
		const cursor = url.searchParams.get('pagination_key');
		if (url.pathname.endsWith('/master')) {
			return cursor === null
				? Response.json({
						data: [
							{
								Date: job.sessionDate,
								Code: '12340',
								CoName: '例',
								CoNameEn: 'Example',
								ProdCat: '011'
							},
							{
								Date: job.sessionDate,
								Code: '45670',
								CoName: '除外',
								CoNameEn: 'Excluded',
								ProdCat: '012'
							}
						],
						pagination_key: 'master+/='
					})
				: Response.json({ data: [] });
		}
		return cursor === null
			? Response.json({
					data: [
						{
							Date: job.sessionDate,
							Code: '12340',
							O: 100,
							H: 110,
							L: 95,
							C: 105,
							Vo: 200,
							Va: 21000
						},
						untraded
					],
					pagination_key: 'prices+/='
				})
			: Response.json({ data: [untraded] });
	});
	const { options, requests } = provider;
	assert.deepEqual(await runJQuantsScanStep(job, master, leaseToken, options), {
		status: 'success',
		cursor: 'master+/='
	});
	assert.equal(requests.length, 1);
	assert.deepEqual(
		await runJQuantsScanStep(job, { ...master, attempts: 1 }, leaseToken, {
			...options,
			budget: null,
			vault: { read: async () => assert.fail('Replayed page must bypass the vault') }
		}),
		{ status: 'success', cursor: 'master+/=' }
	);
	assert.equal(requests.length, 1);
	assert.deepEqual(
		await runJQuantsScanStep(
			job,
			{ ...master, cursor: 'master+/=', pages: 1 },
			leaseToken,
			options
		),
		{ status: 'success', cursor: null }
	);
	assert.deepEqual(await runJQuantsScanStep(job, prices, leaseToken, options), {
		status: 'success',
		cursor: 'prices+/='
	});
	assert.deepEqual(
		await runJQuantsScanStep(
			job,
			{ ...prices, cursor: 'prices+/=', pages: 1 },
			leaseToken,
			options
		),
		{ status: 'success', cursor: null }
	);

	assert.deepEqual(
		requests.map(({ url }) => url.pathname),
		[
			'/v2/equities/master',
			'/v2/equities/master',
			'/v2/equities/bars/daily',
			'/v2/equities/bars/daily'
		]
	);
	assert.deepEqual(
		requests.map(({ url }) => url.searchParams.get('pagination_key')),
		[null, 'master+/=', null, 'prices+/=']
	);
	for (const { url, apiKey, redirect } of requests) {
		assert.equal(url.origin, 'https://api.jquants.com');
		assert.equal(url.searchParams.get('date'), job.sessionDate);
		assert.equal(url.searchParams.get('code'), null);
		assert.equal(apiKey, mockKey);
		assert.equal(redirect, 'manual');
	}
	const masterParts = await store.listParts(scope, 'master');
	const priceParts = await store.listParts(scope, 'prices');
	assert.deepEqual(
		masterParts.map(({ rowCount, skipped }) => [rowCount, skipped]),
		[
			[2, 1],
			[0, 0]
		]
	);
	assert.deepEqual(
		priceParts.map(({ rowCount, skipped, observedAt }) => [rowCount, skipped, observedAt]),
		[
			[2, 1, '2026-05-12T10:00:03.000Z'],
			[1, 1, '2026-05-12T10:00:04.000Z']
		]
	);
	const page = await store.readPart(priceParts[0]);
	assert.equal(page.phase, 'prices');
	assert.equal(page.items[0].bar.availableAt, priceParts[0].observedAt);
	assert.doesNotMatch(JSON.stringify(page), /fake-credential/);
	const { day } = await budget.status('jquants', now());
	assert.deepEqual([day.committed, day.reserved], [4, 0]);
});

test('a disabled or exhausted shared budget prevents provider requests', async () => {
	const { options, requests } = mockProvider();
	await db.prepare('DELETE FROM market_budget_policies').run();
	assert.deepEqual(await runJQuantsScanStep(job, master, leaseToken, options), {
		status: 'failure',
		errorCode: 'budget_exhausted',
		retryable: false
	});
	await budget.setPolicy('jquants', { daily: 1, monthly: 1 });
	const manual = await budget.reserve('jquants', 1, now());
	assert.ok(manual);
	await budget.settle(manual, 1);
	assert.deepEqual(await runJQuantsScanStep(job, master, leaseToken, options), {
		status: 'deferred',
		availableAt: Date.parse('2026-06-01T00:00:00.000Z')
	});
	assert.equal(requests.length, 0);
	assert.deepEqual(await store.listParts(scope, 'master'), []);
});

test('missing or invalid usage fails closed before acquiring a page', async () => {
	const { options, requests } = mockProvider();
	const failure = { status: 'failure', errorCode: 'storage_error', retryable: true };
	assert.deepEqual(
		await runJQuantsScanStep(job, master, leaseToken, { ...options, budget: null }),
		failure
	);
	const usage = await budget.status('jquants', now());
	assert.deepEqual(
		await runJQuantsScanStep(job, master, leaseToken, {
			...options,
			budget: {
				status: async () => ({ ...usage, day: { ...usage.day, remaining: NaN } }),
				reserve: budget.reserve.bind(budget),
				settle: budget.settle.bind(budget)
			}
		}),
		failure
	);
	assert.equal(requests.length, 0);
	assert.equal((await budget.status('jquants', now())).day.committed, 0);
});

test('fixture jobs and missing credentials cannot acquire a page', async () => {
	const { options, requests } = mockProvider();
	assert.deepEqual(
		await runJQuantsScanStep({ ...job, mode: 'fixture' }, master, leaseToken, options),
		{ status: 'failure', errorCode: 'invalid_request', retryable: false }
	);
	assert.deepEqual(
		await runJQuantsScanStep(job, master, leaseToken, {
			...options,
			vault: { read: async () => null }
		}),
		{ status: 'failure', errorCode: 'not_configured', retryable: false }
	);
	assert.equal(requests.length, 0);
	assert.deepEqual(await store.listParts(scope, 'master'), []);
});

for (const [status, errorCode, retryable] of [
	[403, 'authentication', false],
	[429, 'rate_limited', true],
	[503, 'http_error', true]
] as const) {
	test(`classifies HTTP ${status} and charges the attempted call without saving a page`, async () => {
		const { options } = mockProvider(() => new Response(mockKey, { status }));
		assert.deepEqual(await runJQuantsScanStep(job, master, leaseToken, options), {
			status: 'failure',
			errorCode,
			retryable
		});
		assert.deepEqual(await store.listParts(scope, 'master'), []);
		const { day } = await budget.status('jquants', now());
		assert.deepEqual([day.committed, day.reserved], [1, 0]);
	});
}

test('preserves a provider Retry-After without saving or advancing the price page', async () => {
	const { options } = mockProvider(
		() => new Response(null, { status: 429, headers: { 'Retry-After': '180' } })
	);
	assert.deepEqual(await runJQuantsScanStep(job, master, leaseToken, options), {
		status: 'failure',
		errorCode: 'rate_limited',
		retryable: true,
		retryAfterMs: 180_000
	});
	assert.deepEqual(await store.listParts(scope, 'master'), []);
});
