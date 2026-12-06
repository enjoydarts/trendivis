import assert from 'node:assert/strict';
import test from 'node:test';
import { createEodhdProvider } from './eodhd.ts';

const apple = {
	Code: 'AAPL',
	Name: 'Apple Inc',
	Country: 'USA',
	Exchange: 'NASDAQ',
	Currency: 'USD',
	Type: 'Common Stock'
};
const data = {
	date: '2026-11-27',
	open: 100,
	high: 110,
	low: 95,
	close: 105,
	volume: 0,
	adjusted_close: 99
};
const from = '2026-11-01';
const to = '2026-11-30';

test('uses verified US listing metadata and keeps adjusted close separate', async () => {
	const calls: URL[] = [];
	const provider = createEodhdProvider({
		apiKey: 'test-key',
		symbols: ['BRK-B', 'aapl'],
		now: () => new Date('2026-11-30T22:25:00Z'),
		fetch: async (input) => {
			const url = new URL(String(input));
			calls.push(url);
			return Response.json(
				url.pathname.includes('exchange-symbol-list')
					? [apple, { ...apple, Code: 'BRK-B', Name: 'Berkshire Hathaway', Exchange: 'NYSE' }]
					: [data]
			);
		}
	});
	const { items } = await provider.instruments();
	const [brk, aapl] = items;
	assert.equal(brk.id, 'eodhd:US:BRK-B');
	assert.equal(brk.mic, 'XNYS');
	assert.deepEqual(aapl, {
		id: 'eodhd:US:AAPL',
		provider: 'eodhd',
		symbol: 'AAPL',
		name: 'Apple Inc',
		localizedNames: { en: 'Apple Inc' },
		market: 'US',
		mic: 'XNAS',
		currency: 'USD',
		timezone: 'America/New_York',
		asset: 'stock'
	});
	const [bar] = await provider.bars(aapl, from, to);
	assert.deepEqual(bar, {
		session: data.date,
		open: data.open,
		high: data.high,
		low: data.low,
		close: data.close,
		volume: 0,
		volumeBasis: 'split_adjusted',
		adjustedClose: 99,
		basis: 'raw',
		availableAt: '2026-11-30T22:25:00.000Z',
		revision: bar.revision
	});
	assert.match(bar.revision, /^eodhd-eod-v1-[a-f0-9]{64}$/);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].origin, 'https://eodhd.com');
	assert.equal(calls[0].pathname, '/api/exchange-symbol-list/US');
	assert.equal(calls[0].searchParams.get('symbols'), 'BRK-B,AAPL');
	assert.equal(calls[1].pathname, '/api/eod/AAPL.US');
	assert.equal(calls[1].searchParams.get('period'), 'd');
	assert.equal(calls[1].searchParams.get('fmt'), 'json');
	assert.equal(calls[1].searchParams.get('from'), from);
	assert.equal(calls[1].searchParams.get('to'), to);
	assert.equal(calls[1].searchParams.get('api_token'), 'test-key');
	assert.equal((await provider.capabilities()).publicDisplay, false);
});

test('rejects incomplete, unexpected, duplicate or unverified listing metadata', async () => {
	const cases = [
		[],
		[apple, apple],
		[{ ...apple, Code: 'MSFT' }],
		[{ ...apple, Exchange: 'UNKNOWN' }],
		[{ ...apple, Currency: 'JPY' }],
		[{ ...apple, Type: 'Warrant' }],
		{ error: 'Forbidden' }
	];
	for (const payload of cases) {
		const provider = createEodhdProvider({
			apiKey: 'test-key',
			symbols: ['AAPL'],
			fetch: async () => Response.json(payload)
		});
		await assert.rejects(provider.instruments(), /listing/i);
	}
});

test('rejects invalid dates and instrument identities before spending on price data', async () => {
	let calls = 0;
	const provider = createEodhdProvider({
		apiKey: 'test-key',
		symbols: ['AAPL'],
		fetch: async () => {
			calls++;
			return Response.json([apple]);
		}
	});
	const {
		items: [instrument]
	} = await provider.instruments();
	await assert.rejects(provider.bars(instrument, '2026-11-31', to), /date range/i);
	await assert.rejects(provider.bars({ ...instrument, mic: 'XNYS' }, from, to), /instrument/i);
	await assert.rejects(provider.instruments('cursor'), /cursor/i);
	assert.equal(calls, 1);
});

test('rejects malformed, duplicate and out-of-range price rows without returning partial data', async () => {
	let reply: unknown;
	const provider = createEodhdProvider({
		apiKey: 'test-key',
		symbols: ['AAPL'],
		fetch: async (input) =>
			Response.json(String(input).includes('exchange-symbol-list') ? [apple] : reply)
	});
	const {
		items: [instrument]
	} = await provider.instruments();
	for (const invalid of [
		[data, { ...data, high: 2 }],
		[data, data],
		[{ ...data, date: '2026-10-30' }],
		[{ ...data, date: '2026-11-31' }],
		[{ ...data, volume: undefined }],
		[{ ...data, adjusted_close: undefined }],
		[{ ...data, close: '105' }],
		{ error: 'Forbidden' }
	]) {
		reply = invalid;
		await assert.rejects(provider.bars(instrument, from, to), /price/i);
	}
	reply = [];
	assert.deepEqual(await provider.bars(instrument, from, to), []);
});

test('does not expose the key on request failure and protects the call budget', async () => {
	let calls = 0;
	const provider = createEodhdProvider({
		apiKey: 'private-token',
		symbols: ['AAPL'],
		maxCalls: 1,
		fetch: async (input) => {
			calls++;
			throw new Error(String(input));
		}
	});
	await assert.rejects(
		provider.instruments(),
		(error: Error) => !String(error).includes('private-token')
	);
	await assert.rejects(provider.instruments(), /budget/i);
	assert.equal(calls, 1);
});

test('coalesces concurrent listing verification and preserves null price auxiliaries', async () => {
	let listingCalls = 0;
	const provider = createEodhdProvider({
		apiKey: 'test-key',
		symbols: ['VTI'],
		now: () => new Date('2026-11-30T22:25:00Z'),
		fetch: async (input) => {
			if (String(input).includes('exchange-symbol-list')) {
				listingCalls++;
				return Response.json([
					{
						...apple,
						Code: 'VTI',
						Name: 'Vanguard Total Stock Market ETF',
						Exchange: 'NYSE ARCA',
						Type: 'ETF'
					}
				]);
			}
			return Response.json([
				{ ...data, volume: null, adjusted_close: null },
				{ ...data, date: '2026-11-25' }
			]);
		}
	});
	const [first, second] = await Promise.all([provider.instruments(), provider.instruments()]);
	const [listing] = first.items;
	assert.equal(listingCalls, 1);
	assert.equal(listing.asset, 'etf');
	assert.equal(listing.mic, 'ARCX');
	assert.deepEqual(first, second);
	if (listing.localizedNames) listing.localizedNames.en = 'modified';
	assert.equal(second.items[0].localizedNames?.en, 'Vanguard Total Stock Market ETF');
	const prices = await provider.bars(listing, from, to);
	assert.deepEqual(
		prices.map(({ session }) => session),
		['2026-11-25', '2026-11-27']
	);
	assert.equal(prices[1].volume, null);
	assert.equal(prices[1].adjustedClose, null);
});

test('reuses the same revision on refetch and changes it when vendor data changes', async () => {
	let quote = data;
	let observed = new Date('2026-11-30T22:25:00Z');
	const provider = createEodhdProvider({
		apiKey: 'test-key',
		symbols: ['AAPL'],
		now: () => observed,
		fetch: async (input) =>
			Response.json(String(input).includes('exchange-symbol-list') ? [apple] : [quote])
	});
	const {
		items: [instrument]
	} = await provider.instruments();
	const [first] = await provider.bars(instrument, from, to);
	observed = new Date('2026-12-01T00:00:00Z');
	const [refetched] = await provider.bars(instrument, from, to);
	assert.notEqual(refetched.availableAt, first.availableAt);
	assert.equal(refetched.revision, first.revision);
	quote = { ...data, adjusted_close: 98 };
	const [amended] = await provider.bars(instrument, from, to);
	assert.notEqual(amended.revision, first.revision);
});
