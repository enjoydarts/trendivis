import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import type { Instrument } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import { MarketBudget, marketBudgetLimits } from '../../apps/web/src/lib/server/market-budget.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketSplitStore } from '../../apps/web/src/lib/server/market-split-store.ts';
import { postMarketSplitSync } from '../../apps/web/src/lib/server/market-split-sync.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let splits: MarketSplitStore;
let owner: Parameters<typeof postMarketSplitSync>[1];
const authOrigin = new URL('https://trendivis.example.test');
const apiKey = 'synthetic-eodhd-key';
const instrument: Instrument = {
	id: 'eodhd:US:AAPL',
	provider: 'eodhd',
	symbol: 'AAPL',
	name: 'Apple Inc.',
	market: 'US',
	mic: 'XNAS',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'stock'
};
const window = { instrumentId: instrument.id, from: '2019-01-02', to: '2020-09-01' };
const first = '2020-09-02T01:00:00.000Z';
const second = '2020-09-03T01:00:00.000Z';
const third = '2020-09-04T01:00:00.000Z';
const last = '2020-09-05T01:00:00.000Z';
const event = { session: '2020-08-31', priceFactor: 0.25 };
const providerEvent = { date: event.session, split: '4.000000/1.000000' };

function request(payload: unknown = window, origin = authOrigin.origin) {
	return new Request(new URL('/api/v1/market-splits', authOrigin), {
		method: 'POST',
		headers: { origin, 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
}

const unexpectedFetch: typeof fetch = async () => assert.fail('Unexpected provider request');

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'010_market_import',
		'011_market_budgets',
		'013_market_split_observations',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'017_market_budget_policy',
		'018_market_jquants_symbol_index',
		'019_market_combined_history'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${migration}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	const history = new MarketImportStore(db, await runtime.getR2Bucket('HISTORY'));
	await history.save({
		instrument,
		bars: [
			{
				session: window.to,
				open: 100,
				high: 105,
				low: 99,
				close: 102,
				adjustedClose: null,
				volume: 1000,
				volumeBasis: 'split_adjusted',
				basis: 'raw',
				revision: 'fixture-one',
				availableAt: first
			}
		],
		from: window.to,
		to: window.to,
		observedAt: first,
		requests: 2
	});
	splits = new MarketSplitStore(db);
	owner = {
		authOrigin,
		passkeySession: { tokenHash: 'synthetic-owner', issuedAt: Date.now() },
		vault: {
			read: async (provider) => {
				assert.equal(provider, 'eodhd');
				return apiKey;
			}
		},
		instruments: history,
		store: splits,
		budget: new MarketBudget(db)
	};
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_split_observations'),
		db.prepare('DELETE FROM market_split_revisions'),
		db.prepare('DELETE FROM market_budget_reservations')
	]);
});

after(async () => runtime.dispose());

test('split sync requires a passkey session, exact Origin, and bounded strict request fields', async () => {
	assert.equal(
		(await postMarketSplitSync(request(), { ...owner, passkeySession: null }, unexpectedFetch))
			.status,
		401
	);
	assert.equal(
		(
			await postMarketSplitSync(
				request(window, 'https://foreign.example.test'),
				owner,
				unexpectedFetch
			)
		).status,
		403
	);
	const noOrigin = request();
	noOrigin.headers.delete('origin');
	assert.equal((await postMarketSplitSync(noOrigin, owner, unexpectedFetch)).status, 403);
	for (const payload of [
		{ ...window, from: '2020-02-30' },
		{ ...window, from: '2014-01-02' },
		{ ...window, to: '2099-01-01' },
		{ ...window, from: window.to, to: window.from },
		{ ...window, instrumentId: 'eodhd:INDX:GSPC' },
		{ ...window, endpoint: 'https://foreign.example.test' },
		{ ...window, apiKey: 'override' },
		{ ...window, maxCalls: 2 }
	]) {
		assert.equal((await postMarketSplitSync(request(payload), owner, unexpectedFetch)).status, 400);
	}
	assert.equal(
		(
			await postMarketSplitSync(
				request({ ...window, instrumentId: 'eodhd:US:MSFT' }),
				owner,
				unexpectedFetch
			)
		).status,
		404
	);
});

test('one budgeted call persists split metadata and returns a sanitized summary', async () => {
	let calls = 0;
	const response = await postMarketSplitSync(request(), owner, async (input, init) => {
		calls++;
		const url = new URL(String(input));
		assert.equal(url.origin, 'https://eodhd.com');
		assert.equal(url.pathname, '/api/splits/AAPL.US');
		assert.equal(url.searchParams.get('api_token'), apiKey);
		assert.equal(url.searchParams.get('from'), window.from);
		assert.equal(url.searchParams.get('to'), window.to);
		assert.equal(init?.method, 'GET');
		assert.equal(init?.redirect, 'manual');
		return Response.json([{ ...providerEvent, close: 666, token: apiKey }]);
	});
	assert.equal(response.status, 200);
	assert.equal(calls, 1);
	const summary = (await response.json()) as { observedAt: string; revision: string };
	assert.deepEqual(Object.keys(summary).sort(), [
		'from',
		'instrumentId',
		'observedAt',
		'received',
		'requests',
		'revision',
		'to'
	]);
	assert.partialDeepStrictEqual(summary, { ...window, requests: 1, received: 1 });
	assert.deepEqual(await splits.latest(instrument.id, window.from, window.to, summary.observedAt), {
		...window,
		events: [event],
		requests: 1,
		revision: summary.revision,
		observedAt: summary.observedAt
	});
	assert.equal((await new MarketBudget(db).status('eodhd')).day.committed, 1);
});

test('empty split observations persist but vendor denials, missing keys, and blocked budgets cannot write', async () => {
	const noKey = await postMarketSplitSync(
		request(),
		{ ...owner, vault: { read: async () => null } },
		unexpectedFetch
	);
	assert.equal(noKey.status, 409);
	const limited = new MarketBudget(db, marketBudgetLimits({ MARKET_EODHD_DAILY_CALL_LIMIT: 0 }));
	const blocked = await postMarketSplitSync(
		request(),
		{ ...owner, budget: limited },
		unexpectedFetch
	);
	assert.equal(blocked.status, 429);
	const denied = await postMarketSplitSync(
		request(),
		owner,
		async () => new Response(apiKey, { status: 403 })
	);
	assert.equal(denied.status, 502);
	assert.ok(!(await denied.text()).includes(apiKey));
	assert.equal(
		await splits.latest(instrument.id, window.from, window.to, new Date().toISOString()),
		null
	);
	const empty = await postMarketSplitSync(request(), owner, async () => Response.json([]));
	assert.equal(empty.status, 200);
	const info = (await empty.json()) as { observedAt: string; received: number };
	assert.equal(info.received, 0);
	assert.deepEqual(
		(await splits.latest(instrument.id, window.from, window.to, info.observedAt))?.events,
		[]
	);
	assert.equal((await new MarketBudget(db).status('eodhd')).day.committed, 2);
});

test('split history preserves dated observations while deduplicating identical content', async () => {
	const input = { ...window, events: [event], requests: 1 as const };
	const [original, repeated] = await Promise.all([
		splits.save({ ...input, observedAt: first }),
		splits.save({ ...input, observedAt: second })
	]);
	assert.equal(original.revision, repeated.revision);
	const corrected = await splits.save({ ...input, events: [], observedAt: third });
	const narrow = await splits.save({ ...input, from: event.session, observedAt: last });
	assert.notEqual(original.revision, corrected.revision);
	assert.notEqual(original.revision, narrow.revision);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_split_revisions').first('count'),
		3
	);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM market_split_observations').first('count'),
		4
	);
	assert.equal(
		await splits.latest(instrument.id, window.from, window.to, '2020-09-01T23:59:00Z'),
		null
	);
	assert.deepEqual(await splits.latest(instrument.id, window.from, window.to, first), original);
	assert.deepEqual(await splits.latest(instrument.id, window.from, window.to, second), repeated);
	assert.deepEqual(await splits.latest(instrument.id, window.from, window.to, last), corrected);
	assert.deepEqual(await splits.latest(instrument.id, event.session, window.to, last), narrow);
});
