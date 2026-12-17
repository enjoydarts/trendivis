import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderError } from './live-http.ts';
import { fetchDailyMarketIndices } from './market-index-bulk.ts';

const session = '2026-12-16';

test('fetches EODHD INDX daily JSON and preserves index closes with missing OHLC', async () => {
	let calls = 0;
	const result = await fetchDailyMarketIndices('eodhd', 'test-key', session, async (input) => {
		calls++;
		const url = new URL(String(input));
		assert.equal(url.origin, 'https://eodhd.com');
		assert.equal(url.pathname, '/api/eod-bulk-last-day/INDX');
		assert.equal(url.searchParams.get('date'), session);
		assert.equal(url.searchParams.get('api_token'), 'test-key');
		return Response.json([
			{ code: 'SOX', date: session, open: null, high: null, low: null, close: 123.4 }
		]);
	});
	assert.equal(calls, 1);
	assert.deepEqual(result, {
		rows: [{ code: 'SOX', open: null, high: null, low: null, close: 123.4 }],
		complete: true
	});
});

test('paginates J-Quants daily index rows and reports incomplete when request budget ends', async () => {
	let calls = 0;
	const result = await fetchDailyMarketIndices(
		'jquants',
		'test-key',
		session,
		async (input, init) => {
			calls++;
			const url = new URL(String(input));
			assert.equal(url.pathname, '/v2/indices/bars/daily');
			assert.equal(url.searchParams.get('date'), session);
			assert.equal(new Headers(init?.headers).get('x-api-key'), 'test-key');
			if (calls === 1) {
				assert.equal(url.searchParams.has('pagination_key'), false);
				return Response.json({
					data: [{ Date: session, Code: '0000', O: null, H: null, L: null, C: 100 }],
					pagination_key: 'next'
				});
			}
			assert.equal(url.searchParams.get('pagination_key'), 'next');
			return Response.json({
				data: [{ Date: session, Code: '0028', O: 1, H: 2, L: 0.5, C: 1.5 }]
			});
		},
		2
	);
	assert.equal(calls, 2);
	assert.equal(result.complete, true);
	assert.deepEqual(
		result.rows.map(({ code }) => code),
		['0000', '0028']
	);

	const partial = await fetchDailyMarketIndices(
		'jquants',
		'test-key',
		session,
		async () => Response.json({ data: [], pagination_key: 'more' }),
		1
	);
	assert.deepEqual(partial, { rows: [], complete: false });
});

test('rejects mismatched dates, duplicate codes, and HTTP failures', async () => {
	await assert.rejects(
		fetchDailyMarketIndices('eodhd', 'test-key', session, async () =>
			Response.json([{ code: 'SOX', date: '2026-12-15', close: 1 }])
		),
		(error: unknown) => error instanceof ProviderError && error.code === 'invalid_response'
	);
	await assert.rejects(
		fetchDailyMarketIndices('jquants', 'test-key', session, async () =>
			Response.json({
				data: [
					{ Date: session, Code: '0000', C: 1 },
					{ Date: session, Code: '0000', C: 2 }
				]
			})
		),
		(error: unknown) => error instanceof ProviderError && error.code === 'invalid_response'
	);
	await assert.rejects(
		fetchDailyMarketIndices(
			'eodhd',
			'test-key',
			session,
			async () => new Response(null, { status: 503 })
		),
		(error: unknown) => error instanceof ProviderError && error.code === 'http_error'
	);
});
