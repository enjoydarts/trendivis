import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketWatchlistStore } from '../../apps/web/src/lib/server/market-watchlist.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketWatchlistStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	await db
		.prepare(
			await readFile(new URL('../../migrations/012_market_watchlist.sql', import.meta.url), 'utf8')
		)
		.run();
	store = new MarketWatchlistStore(db);
});

beforeEach(async () => {
	await db.prepare('DELETE FROM market_watchlist').run();
});

after(async () => runtime.dispose());

test('watchlist additions use canonical provider symbols and deduplicate concurrent aliases', async () => {
	const counts = await Promise.all([
		store.add('jquants', '7203、72030\n706a'),
		new MarketWatchlistStore(db).add('jquants', '72030'),
		store.add('eodhd', 'aapl.us AAPL; SOX.INDX')
	]);
	assert.equal(counts[0]! + counts[1]!, 2);
	assert.equal(counts[2], null);
	assert.equal(await store.add('eodhd', 'aapl.us AAPL\tsox.indx, gspc.indx'), 3);
	assert.deepEqual(await new MarketWatchlistStore(db).list(), [
		{ provider: 'eodhd', symbol: 'AAPL', enabled: true },
		{ provider: 'eodhd', symbol: 'GSPC.INDX', enabled: true },
		{ provider: 'eodhd', symbol: 'SOX.INDX', enabled: true },
		{ provider: 'jquants', symbol: '706A0', enabled: true },
		{ provider: 'jquants', symbol: '72030', enabled: true }
	]);
});

test('invalid inputs leave the whole watchlist unchanged', async () => {
	assert.equal(await store.add('eodhd', 'AAPL, NOTSUPPORTED.INDX'), null);
	assert.equal(await store.add('jquants', '7203, abc'), null);
	assert.equal(await store.add('fixture', '7203'), null);
	assert.equal(await store.add('jquants', ' , \n'), null);
	assert.equal(await store.add('eodhd', 'AAPL '.repeat(1000)), null);
	assert.deepEqual(await store.list(), []);
});

test('a full 100-symbol submission fits in one write and the list can grow beyond it', async () => {
	assert.equal(
		await store.add('eodhd', Array.from({ length: 100 }, (_, i) => `T${i}`).join(' ')),
		100
	);
	assert.equal(await store.add('eodhd', 'MSFT.US'), 1);
	assert.equal((await store.list({ enabledOnly: true })).length, 101);
});

test('paused symbols are excluded from scans and duplicate adds preserve their state', async () => {
	await store.add('eodhd', 'SPY.US');
	assert.equal(await store.setEnabled('eodhd', 'spy.us', false), true);
	assert.equal(await store.add('eodhd', 'SPY'), 0);
	assert.deepEqual(await store.list(), [{ provider: 'eodhd', symbol: 'SPY', enabled: false }]);
	assert.deepEqual(await store.list({ enabledOnly: true }), []);

	assert.equal(await store.setEnabled('eodhd', 'SPY', true), true);
	assert.equal(await store.setEnabled('eodhd', 'SPY', true), true);
	assert.deepEqual(await store.list({ enabledOnly: true }), [
		{ provider: 'eodhd', symbol: 'SPY', enabled: true }
	]);
	assert.equal(await store.remove('eodhd', 'spy.us'), true);
	assert.equal(await store.remove('eodhd', 'SPY'), false);
	assert.equal(await store.setEnabled('eodhd', 'SPY', true), false);
	assert.deepEqual(await store.list(), []);
});
