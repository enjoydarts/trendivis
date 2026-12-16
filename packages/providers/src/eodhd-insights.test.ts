import assert from 'node:assert/strict';
import test from 'node:test';
import { createEodhdInsightsClient } from './eodhd-insights.ts';

const session = '2026-12-11';
const priceHeader = 'Code,Ex,Date,Open,High,Low,Close,Adjusted_close,Volume';

test('reads the current USD/JPY quote with a millisecond timestamp and rejects other pairs', async () => {
	let quote = { code: 'USDJPY.FOREX', close: 161.805, timestamp: 1797354300 };
	const client = createEodhdInsightsClient('test-key', async (input) => {
		const url = new URL(String(input));
		assert.equal(url.pathname, '/api/real-time/USDJPY.FOREX');
		assert.equal(url.searchParams.get('fmt'), 'json');
		return Response.json(quote);
	});
	assert.deepEqual(await client.liveUsdJpy(), { rate: 161.805, quoteTimestamp: 1797354300000 });
	quote = { ...quote, code: 'EURUSD.FOREX' };
	await assert.rejects(() => client.liveUsdJpy(), { code: 'invalid_response' });
	quote = { ...quote, code: 'USDJPY.FOREX', close: 0 };
	await assert.rejects(() => client.liveUsdJpy(), { code: 'invalid_response' });
});

function priceCsv(rows: string[]): Response {
	return new Response([priceHeader, ...rows].join('\n'), {
		headers: { 'content-type': 'text/csv' }
	});
}

function priceRow(code: string, date: string, close: string, volume: string): string {
	return `${code},US,${date},100,110,90,${close},${close},${volume}`;
}

const listings = [
	{
		Code: 'AAPL',
		Name: 'Apple Inc',
		Exchange: 'NASDAQ',
		Currency: 'USD',
		Type: 'Common Stock',
		Isin: 'US0378331005'
	},
	{
		Code: 'IBM',
		Name: 'International Business Machines',
		Exchange: 'NYSE',
		Currency: 'USD',
		Type: 'Common Stock',
		Isin: null
	},
	{ Code: 'OTCM', Name: 'OTC Example', Exchange: 'OTC', Currency: 'USD', Type: 'Common Stock' },
	{ Code: 'FUND', Name: 'Fund Example', Exchange: 'NYSE', Currency: 'USD', Type: 'ETF' },
	{
		Code: 'PREF',
		Name: 'Preferred Example',
		Exchange: 'NASDAQ',
		Currency: 'USD',
		Type: 'Preferred Stock'
	}
];

test('filters the composite US feed, maps inverse splits and reads exact-date FX within budget', async () => {
	const calls: URL[] = [];
	const client = createEodhdInsightsClient('test-key', async (input) => {
		const url = new URL(String(input));
		calls.push(url);
		if (url.pathname === '/api/exchange-symbol-list/US') return Response.json(listings);
		if (url.pathname === '/api/eod-bulk-last-day/US' && !url.searchParams.has('type')) {
			const date = url.searchParams.get('date');
			assert.equal(url.searchParams.get('fmt'), 'csv');
			return priceCsv([
				priceRow('AAPL', date!, '100', '1000'),
				priceRow('IBM', date!, '0', '500'),
				priceRow('OTCM', date!, 'bad', '')
			]);
		}
		if (url.searchParams.get('type') === 'splits') {
			return Response.json([
				{ code: 'AAPL', exchange: 'US', date: session, split: '4.000000/1.000000' },
				{ code: 'OTCM', exchange: 'US', date: session, split: 'bad' }
			]);
		}
		if (url.pathname === '/api/eod/USDJPY.FOREX') {
			assert.equal(url.searchParams.get('from'), session);
			assert.equal(url.searchParams.get('to'), session);
			return Response.json([{ date: session, close: 150.25 }]);
		}
		return Response.json([]);
	});

	assert.deepEqual(await client.listings(), [
		{
			symbol: 'AAPL',
			name: 'Apple Inc',
			venue: 'Nasdaq',
			asset: 'stock',
			identity: 'isin:US0378331005'
		},
		{
			symbol: 'IBM',
			name: 'International Business Machines',
			venue: 'NYSE',
			asset: 'stock',
			identity: 'IBM.NYSE'
		}
	]);
	assert.deepEqual(
		await client.prices(session),
		new Map([['AAPL', { close: 100, volume: 1_000, open: 100, high: 110, low: 90 }]])
	);
	assert.deepEqual(await client.splits(session), new Map([['AAPL', 0.25]]));
	assert.equal(await client.usdJpy(session), 150.25);
	assert.equal(calls.length, 4);
	assert.equal(calls[1].searchParams.get('date'), session);
	assert.equal(calls[2].searchParams.get('type'), 'splits');
	assert.equal(
		calls.every((url) => url.searchParams.get('api_token') === 'test-key'),
		true
	);

	await client.prices('2026-12-10');
	await assert.rejects(client.splits('2026-12-10'), { code: 'budget_exhausted' });
	assert.equal(calls.length, 5);
});

test('optionally includes US-listed ETFs in one shared listing and bulk roster', async () => {
	const calls: URL[] = [];
	const client = createEodhdInsightsClient(
		'test-key',
		async (input) => {
			const url = new URL(String(input));
			calls.push(url);
			if (url.pathname === '/api/exchange-symbol-list/US') {
				assert.equal(url.searchParams.has('type'), false);
				return Response.json([
					...listings,
					{ Code: 'ARCA', Name: 'Arca ETF', Exchange: 'NYSE ARCA', Currency: 'USD', Type: 'ETF' },
					{
						Code: 'AMEX',
						Name: 'American ETF',
						Exchange: 'NYSE MKT',
						Currency: 'USD',
						Type: 'ETF'
					},
					{ Code: 'BATS', Name: 'BZX ETF', Exchange: 'BATS', Currency: 'USD', Type: 'ETF' },
					{
						Code: 'FUND2',
						Name: 'Other exchange fund',
						Exchange: 'OTC',
						Currency: 'USD',
						Type: 'ETF'
					}
				]);
			}
			if (url.searchParams.get('type') === 'splits') {
				return Response.json([
					{ code: 'ARCA', date: session, split: '2/1' },
					{ code: 'FUND', date: session, split: '3/1' }
				]);
			}
			return priceCsv([
				priceRow('AAPL', session, '100', '100'),
				priceRow('ARCA', session, '101', '200'),
				priceRow('AMEX', session, '102', '300'),
				priceRow('BATS', session, '103', '400'),
				priceRow('FUND', session, '104', '500'),
				priceRow('FUND2', session, '105', '600')
			]);
		},
		5,
		{ includeEtfs: true }
	);

	const roster = await client.listings();
	assert.deepEqual(
		roster.map(({ symbol, venue, asset }) => [symbol, venue, asset]),
		[
			['AAPL', 'Nasdaq', 'stock'],
			['IBM', 'NYSE', 'stock'],
			['FUND', 'NYSE', 'etf'],
			['ARCA', 'NYSE Arca', 'etf'],
			['AMEX', 'NYSE American', 'etf'],
			['BATS', 'Cboe BZX', 'etf']
		]
	);
	assert.deepEqual(
		await client.prices(session),
		new Map([
			['AAPL', { close: 100, volume: 100, open: 100, high: 110, low: 90 }],
			['FUND', { close: 104, volume: 500, open: 100, high: 110, low: 90 }],
			['ARCA', { close: 101, volume: 200, open: 100, high: 110, low: 90 }],
			['AMEX', { close: 102, volume: 300, open: 100, high: 110, low: 90 }],
			['BATS', { close: 103, volume: 400, open: 100, high: 110, low: 90 }]
		])
	);
	assert.deepEqual(
		await client.splits(session),
		new Map([
			['ARCA', 0.5],
			['FUND', 1 / 3]
		])
	);
	assert.equal(calls.filter((url) => url.pathname === '/api/exchange-symbol-list/US').length, 1);
});

test('fetches one exchange-wide live quote batch and preserves provider timestamps and raw closes', async () => {
	const calls: URL[] = [];
	const client = createEodhdInsightsClient(
		'test-key',
		async (input) => {
			const url = new URL(String(input));
			calls.push(url);
			return Response.json([
				{
					code: 'AAPL.US',
					timestamp: 1_794_320_100,
					close: 314.86,
					previousClose: 317.31,
					volume: 34_509_408
				},
				{
					code: 'BRK.B.US',
					timestamp: 1_794_320_100,
					close: 505.25,
					previousClose: null,
					volume: 'invalid'
				},
				{ code: 'OLD.US', timestamp: 1, close: 2, previousClose: 1, volume: 3 },
				{ code: 'BAD.US', timestamp: 0, close: 2, volume: 3 },
				{ code: 'INCOMPLETE.US', timestamp: 1_794_320_100, close: null },
				{ code: 'IBM.NYSE', timestamp: 1_794_320_100, close: 100 }
			]);
		},
		1
	);

	assert.deepEqual(await client.liveUs(), [
		{
			symbol: 'AAPL',
			timestamp: 1_794_320_100_000,
			close: 314.86,
			previousClose: 317.31,
			volume: 34_509_408
		},
		{
			symbol: 'BRK.B',
			timestamp: 1_794_320_100_000,
			close: 505.25,
			previousClose: null,
			volume: null
		},
		{ symbol: 'OLD', timestamp: 1_000, close: 2, previousClose: 1, volume: 3 }
	]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].pathname, '/api/real-time/AAPL.US');
	assert.equal(calls[0].searchParams.get('ex'), 'US');
	assert.equal(calls[0].searchParams.get('fmt'), 'json');
	assert.equal(calls[0].searchParams.get('api_token'), 'test-key');
});

test('rejects malformed live bulk responses and duplicate symbols', async () => {
	const invalid = createEodhdInsightsClient('test-key', async () =>
		Response.json({ error: 'bad' })
	);
	await assert.rejects(invalid.liveUs(), { code: 'invalid_response' });
	const duplicate = createEodhdInsightsClient('test-key', async () =>
		Response.json([
			{ code: 'AAPL.US', timestamp: 1_794_320_100, close: 10 },
			{ code: 'AAPL.US', timestamp: 1_794_320_101, close: 11 }
		])
	);
	await assert.rejects(duplicate.liveUs(), { code: 'invalid_response' });
});

test('rejects the bulk endpoint date fallback even when the row is outside the eligible roster', async () => {
	const client = createEodhdInsightsClient('test-key', async (input) => {
		const url = new URL(String(input));
		if (url.pathname === '/api/exchange-symbol-list/US') return Response.json(listings);
		if (url.searchParams.get('type') === 'splits') {
			return Response.json([{ code: 'OTCM', date: '2026-12-10', split: '2/1' }]);
		}
		return priceCsv([priceRow('OTCM', '2026-12-10', '-1', '')]);
	});
	await assert.rejects(client.prices(session), { code: 'invalid_response' });
	await assert.rejects(client.splits(session), { code: 'invalid_response' });
});

test('rejects duplicate eligible prices but skips an incomplete eligible quote', async () => {
	let prices = priceCsv([priceRow('AAPL', session, '', '100')]);
	const client = createEodhdInsightsClient('test-key', async (input) => {
		const url = new URL(String(input));
		return url.pathname === '/api/exchange-symbol-list/US' ? Response.json(listings) : prices;
	});
	assert.deepEqual(await client.prices(session), new Map());
	prices = priceCsv([
		priceRow('AAPL', session, '100', '100'),
		priceRow('AAPL', session, '101', '100')
	]);
	await assert.rejects(client.prices(session), { code: 'invalid_response' });
});

test('returns null when the exact USD/JPY session is unavailable', async () => {
	const client = createEodhdInsightsClient('test-key', async () =>
		Response.json([{ date: '2026-12-10', close: 150 }])
	);
	assert.equal(await client.usdJpy(session), null);
});

test('fetches individual symbol histories and applies inverse split ratios', async () => {
	const calls: URL[] = [];
	const client = createEodhdInsightsClient(
		'test-key',
		async (input) => {
			const url = new URL(String(input));
			calls.push(url);
			if (url.pathname === '/api/eod/NVDA.US')
				return Response.json([
					{
						date: session,
						open: 99,
						high: 101,
						low: 98,
						close: 100,
						adjusted_close: 98.5,
						volume: 12
					},
					{ date: '2026-12-10', close: 99, adjusted_close: 'invalid', volume: 10 },
					{ date: '2026-12-09', close: 98, volume: 9 }
				]);
			if (url.pathname === '/api/splits/NVDA.US')
				return Response.json([{ date: session, split: '4.000000/1.000000' }]);
			return Response.json([]);
		},
		20
	);
	assert.deepEqual(await client.history('nvda', '2026-12-09', session), [
		{ session, close: 100, adjustedClose: 98.5, volume: 12, open: 99, high: 101, low: 98 },
		{ session: '2026-12-10', close: 99, adjustedClose: null, volume: 10 },
		{ session: '2026-12-09', close: 98, adjustedClose: null, volume: 9 }
	]);
	assert.deepEqual(await client.splitHistory('NVDA', session, session), [
		{ session, priceFactor: 0.25 }
	]);
	assert.equal(calls[0].searchParams.get('from'), '2026-12-09');
	assert.equal(calls[0].searchParams.get('to'), session);
	assert.equal(calls[1].searchParams.get('fmt'), 'json');
});

test('rejects invalid ranges, duplicate history sessions, and missing fields', async () => {
	const client = createEodhdInsightsClient('test-key', async () =>
		Response.json([
			{ date: session, close: 100, volume: 1 },
			{ date: session, close: 101, volume: 2 }
		])
	);
	await assert.rejects(client.history('NVDA', '2026-12-12', session), { code: 'invalid_request' });
	await assert.rejects(client.history('NVDA', session, session), { code: 'invalid_response' });
	const missing = createEodhdInsightsClient('test-key', async () =>
		Response.json([{ date: session, split: '2/1' }])
	);
	await assert.rejects(missing.history('NVDA', session, session), { code: 'invalid_response' });
});

test('reads documented usage fields, including extra credits, and normalizes the date', async () => {
	const client = createEodhdInsightsClient('test-key', async () =>
		Response.json({
			dailyRateLimit: '20',
			apiRequests: '3',
			extraLimit: '1000',
			apiRequestsDate: `${session}T00:00:00Z`,
			email: 'private@example.com'
		})
	);
	assert.deepEqual(await client.usage(), {
		dailyLimit: 20,
		calls: 3,
		date: session,
		extraLimit: 1000
	});
});

test('defaults missing or malformed extra credits to zero', async () => {
	for (const extraLimit of [undefined, 1.5, -1, '1.5', 'not-a-number', [], {}]) {
		const client = createEodhdInsightsClient('test-key', async () =>
			Response.json({
				dailyRateLimit: 20,
				apiRequests: 3,
				apiRequestsDate: `${session}T00:00:00Z`,
				extraLimit,
				email: 'private@example.com'
			})
		);
		assert.deepEqual(await client.usage(), {
			dailyLimit: 20,
			calls: 3,
			date: session,
			extraLimit: 0
		});
	}
});
