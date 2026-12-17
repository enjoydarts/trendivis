import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	collectDailyMarketIndices,
	dailyIndexTargets
} from '../../apps/web/src/lib/server/market-index-collector.ts';
import { MarketBudget } from '../../apps/web/src/lib/server/market-budget.ts';
import { advanceMarketIndexBackfill } from '../../apps/web/src/lib/server/market-index-backfill.ts';
import { MarketIndexStore } from '../../apps/web/src/lib/server/market-index-store.ts';
import { loadMarketVaultKey, MarketVault } from '../../apps/web/src/lib/server/market-vault.ts';

test('global and JP index feeds retain their own dates and skip off-schedule ticks', () => {
	assert.deepEqual(dailyIndexTargets(Date.parse('2026-12-17T10:00:00Z')), [
		{ provider: 'eodhd', date: '2026-12-16' },
		{ provider: 'jquants', date: '2026-12-17' }
	]);
	assert.deepEqual(dailyIndexTargets(Date.parse('2026-12-20T10:00:00Z')), [
		{ provider: 'eodhd', date: '2026-12-19' }
	]);
	assert.deepEqual(dailyIndexTargets(Date.parse('2026-12-17T10:10:00Z')), []);
});

test('collects both index batches once and charges 100 EODHD credits for one request', async (t) => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const DB = await runtime.getD1Database('DB');
	const HISTORY = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const migration of [
		'008_passkeys',
		'009_market_credentials',
		'010_market_import',
		'011_market_budgets',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'017_market_budget_policy',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'080_market_jquants_compact_master',
		'089_market_index_captures',
		'090_market_index_backfill'
	]) {
		const sql = await readFile(
			new URL('../../migrations/' + migration + '.sql', import.meta.url),
			'utf8'
		);
		await DB.batch(
			sql
				.split(';')
				.filter((part) => part.trim())
				.map((part) => DB.prepare(part))
		);
	}
	const owner = { tokenHash: 'test-owner-session', issuedAt: Date.now() };
	await DB.batch([
		DB.prepare("INSERT INTO passkey_owner VALUES(1,'fixture')"),
		DB.prepare(`INSERT INTO passkey_credentials
			(id,label,public_key,sign_count,transports,created_at) VALUES ('test','test',x'00',0,'[]',0)`),
		DB.prepare("INSERT INTO passkey_sessions VALUES(?,'test',?,?)").bind(
			owner.tokenHash,
			owner.issuedAt,
			owner.issuedAt + 60_000
		)
	]);
	const secret = Buffer.alloc(32, 7).toString('base64');
	const key = await loadMarketVaultKey(secret);
	assert.ok(key);
	const vault = new MarketVault(DB, key);
	await vault.save('eodhd', 'mock-eodhd', owner);
	await vault.save('jquants', 'mock-jquants', owner);
	const budget = new MarketBudget(DB);
	await budget.setPolicy('eodhd', { daily: 100, monthly: 200 });
	await budget.setPolicy('jquants', { daily: 10, monthly: 100 });

	const calls: string[] = [];
	const request: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		calls.push(url.pathname);
		if (url.pathname === '/api/eod-bulk-last-day/INDX') {
			assert.equal(url.searchParams.get('date'), '2026-12-16');
			return Response.json([
				{ code: 'SOX', date: '2026-12-16', open: 6900, high: 6980, low: 6890, close: 6960 },
				{ code: 'GDAXI', date: '2026-12-16', close: 23300 }
			]);
		}
		assert.equal(url.pathname, '/v2/indices/bars/daily');
		assert.equal(url.searchParams.get('date'), '2026-12-17');
		assert.equal(new Headers(init?.headers).get('x-api-key'), 'mock-jquants');
		return Response.json({ data: [{ Code: '0000', Date: '2026-12-17', C: 3390 }] });
	};
	const at = Date.parse('2026-12-17T10:00:00Z');
	const env = { DB, HISTORY, MARKET_DATA_VAULT_KEY: secret };
	await collectDailyMarketIndices(env, at, request, () => new Date(at));
	await collectDailyMarketIndices(env, at + 3_600_000, request, () => new Date(at + 3_600_000));
	assert.deepEqual(calls.sort(), ['/api/eod-bulk-last-day/INDX', '/v2/indices/bars/daily']);
	const store = new MarketIndexStore(DB, HISTORY);
	assert.deepEqual((await store.readLatest('eodhd'))?.rows.map((r) => r.code).sort(), [
		'GDAXI',
		'SOX'
	]);
	assert.deepEqual(
		await DB.prepare(
			`SELECT instrument_id,from_session,to_session,received,stored
			FROM market_import_jobs WHERE instrument_id='eodhd:INDX:SOX'`
		).first(),
		{
			instrument_id: 'eodhd:INDX:SOX',
			from_session: '2026-12-16',
			to_session: '2026-12-16',
			received: 1,
			stored: 1
		}
	);
	assert.equal((await store.readLatest('jquants'))?.rows[0]?.close, 3390);
	assert.equal((await budget.status('eodhd', new Date(at))).day.committed, 100);
	assert.equal((await budget.status('jquants', new Date(at))).day.committed, 1);

	await DB.prepare(
		`INSERT INTO market_index_backfill_cursors
		(provider,from_date,to_date,next_date) VALUES ('eodhd','2026-12-15','2026-12-16','2026-12-16')`
	).run();
	assert.equal(await advanceMarketIndexBackfill(env, 'eodhd', request, () => new Date(at)), 0);
	assert.equal(await advanceMarketIndexBackfill(env, 'eodhd', request, () => new Date(at)), 60);
	assert.equal(calls.length, 2, 'completed data and exhausted budgets do not call EODHD');
	await budget.setPolicy('eodhd', { daily: 200, monthly: 200 });
	const enqueuedMonths: string[] = [];
	assert.equal(
		await advanceMarketIndexBackfill(
			env,
			'eodhd',
			async (input) => {
				assert.equal(new URL(String(input)).searchParams.get('date'), '2026-12-15');
				return Response.json([]);
			},
			() => new Date(at + 61_000),
			async (provider, month) => {
				enqueuedMonths.push(`${provider}:${month}`);
			}
		),
		null
	);
	assert.deepEqual(enqueuedMonths, ['eodhd:2026-12']);
	assert.deepEqual(
		await DB.prepare(
			`SELECT status,processed_count,saved_count,missing_count
		FROM market_index_backfill_cursors WHERE provider='eodhd'`
		).first(),
		{
			status: 'complete',
			processed_count: 2,
			saved_count: 1,
			missing_count: 1
		}
	);
});
