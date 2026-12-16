import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { collectUsLive, readUsLive } from '../../apps/web/src/lib/server/insights/us-live.ts';
import { UsUniverseStore } from '../../apps/web/src/lib/server/insights/us-universe-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;
let env: Parameters<typeof collectUsLive>[0];
const session = '2026-12-11';
const sessionInfo = exchangeSessions('US', session, session)![0]!;
const opensAt = Date.parse(sessionInfo.opensAt!);
const closesAt = Date.parse(sessionInfo.closesAt!);
const slot = opensAt + 15 * 60_000;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'009_market_credentials.sql',
		'011_market_budgets.sql',
		'017_market_budget_policy.sql',
		'065_insights_us_universe.sql',
		'088_us_universe_claim_queue.sql',
		'066_insights_us_live.sql',
		'077_insights_us_etfs.sql',
		'078_us_etf_backfill.sql',
		'079_insights_us_universe_recent_batches.sql'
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
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	const keyBytes = new Uint8Array(32).fill(7);
	const encodedKey = btoa(String.fromCharCode(...keyBytes));
	const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: nonce,
			additionalData: new TextEncoder().encode('trendivis.market_credentials.v1:eodhd')
		},
		cryptoKey,
		new TextEncoder().encode('test-api-key')
	);
	await db
		.prepare(
			'INSERT INTO market_credentials(provider,format_version,nonce,ciphertext) VALUES(?,1,?,?)'
		)
		.bind('eodhd', nonce, ciphertext)
		.run();
	await db
		.prepare('INSERT INTO market_budget_policies(provider,daily_limit,monthly_limit) VALUES(?,?,?)')
		.bind('eodhd', 100_000, 1_000_000)
		.run();
	env = {
		DB: db as unknown as D1Database,
		HISTORY: history,
		MARKET_DATA_VAULT_KEY: encodedKey,
		MARKET_EODHD_DAILY_CALL_LIMIT: 100_000,
		MARKET_EODHD_MONTHLY_CALL_LIMIT: 1_000_000
	};
});

async function freezeRoster(date: string) {
	const store = new UsUniverseStore(db as unknown as D1Database, history);
	await store.ensureJob(
		date,
		[{ symbol: 'AAPL', name: 'Apple', venue: 'Nasdaq', identity: 'apple', securityId: 'apple' }],
		`${date}T22:00:00.000Z`,
		Date.parse(`${date}T22:00:00.000Z`)
	);
	await db.batch([
		db
			.prepare("UPDATE insights_us_universe_jobs SET status='complete' WHERE session_date=?")
			.bind(date),
		db
			.prepare(
				"UPDATE insights_us_universe_symbols SET status='complete',has_data=1 WHERE session_date=?"
			)
			.bind(date)
	]);
}

function fetchWith(rows: unknown[], calls: { count: number }) {
	return async (input: RequestInfo | URL) => {
		if (String(input).includes('/api/real-time/')) {
			calls.count++;
			return Response.json(rows);
		}
		return Response.json({
			dailyRateLimit: 100_000,
			apiRequests: 0,
			apiRequestsDate: '2026-12-11',
			extraLimit: 0
		});
	};
}

test('stores one eligible live observation and returns freshness and direction aggregates', async () => {
	await freezeRoster(session);
	const calls = { count: 0 };
	const timestamp = slot - 60_000;
	assert.equal(
		await collectUsLive(env, session, slot, closesAt, {
			now: slot + 30_000,
			requestFetch: fetchWith(
				[
					{
						code: 'AAPL.US',
						timestamp: Math.floor(timestamp / 1000),
						close: 215.1,
						previousClose: 214.5,
						volume: 1234
					}
				],
				calls
			)
		}),
		true
	);
	assert.equal(calls.count, 1);
	assert.deepEqual(await readUsLive(db as unknown as D1Database, history), {
		session,
		slot,
		observedAt: slot + 30_000,
		quoteTimestamp: timestamp,
		quoteCount: 1,
		freshCount: 1,
		risingCount: 1,
		flatCount: 0,
		fallingCount: 0
	});
});

test('rejects a prior-session quote and a timestamp beyond the scheduled slot', async () => {
	const date = '2026-12-10';
	await freezeRoster(date);
	const info = exchangeSessions('US', date, date)![0]!;
	const open = Date.parse(info.opensAt!);
	const close = Date.parse(info.closesAt!);
	const currentSlot = open + 15 * 60_000;
	{
		const calls = { count: 0 };
		assert.equal(
			await collectUsLive(env, date, currentSlot, close, {
				now: currentSlot + 30_000,
				requestFetch: fetchWith(
					[
						{
							code: 'AAPL.US',
							timestamp: Math.floor((open - 60_000) / 1000),
							close: 215,
							previousClose: 214,
							volume: 10
						}
					],
					calls
				)
			}),
			false
		);
		assert.equal(calls.count, 1);
	}
	const calls = { count: 0 };
	assert.equal(
		await collectUsLive(env, date, currentSlot + 1, close, {
			now: currentSlot + 30_000,
			requestFetch: fetchWith([], calls)
		}),
		false
	);
	assert.equal(calls.count, 0);
	assert.equal((await readUsLive(db as unknown as D1Database, history))?.session, session);
});

test('charges and fetches a slot only once when collectors race', async () => {
	const date = '2026-12-09';
	await freezeRoster(date);
	const info = exchangeSessions('US', date, date)![0]!;
	const open = Date.parse(info.opensAt!);
	const close = Date.parse(info.closesAt!);
	const currentSlot = open + 15 * 60_000;
	const calls = { count: 0 };
	const options = {
		now: currentSlot + 20_000,
		requestFetch: fetchWith(
			[
				{
					code: 'AAPL.US',
					timestamp: Math.floor(currentSlot / 1000),
					close: 215,
					previousClose: 214,
					volume: 10
				}
			],
			calls
		)
	};
	const results = await Promise.all([
		collectUsLive(env, date, currentSlot, close, options),
		collectUsLive(env, date, currentSlot, close, options)
	]);
	assert.equal(results.filter(Boolean).length, 1);
	assert.equal(calls.count, 1);
	const reservations = await db
		.prepare("SELECT COUNT(*) AS count FROM market_budget_reservations WHERE provider='eodhd'")
		.first<{ count: number }>();
	assert.equal(reservations?.count, 3);
});

test('does not make a provider request when the market is closed', async () => {
	const calls = { count: 0 };
	assert.equal(
		await collectUsLive(env, '2026-12-12', slot, closesAt, {
			now: slot + 30_000,
			requestFetch: fetchWith([], calls)
		}),
		false
	);
	assert.equal(calls.count, 0);
});

after(async () => runtime.dispose());
