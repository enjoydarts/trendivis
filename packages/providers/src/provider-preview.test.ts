import assert from 'node:assert/strict';
import test from 'node:test';
import { marketPreviewRequest, previewMarketHistory } from './provider-preview.ts';

test('checks a J-Quants instrument through pagination and normalizes its daily response', async () => {
	const day = '2026-08-19';
	const requested = marketPreviewRequest('jquants', '706a', day, day);
	const calls: URL[] = [];
	const preview = await previewMarketHistory(requested, 'synthetic-preview-key', async (input) => {
		const url = new URL(String(input));
		calls.push(url);
		if (url.pathname.endsWith('/master')) {
			assert.equal(url.searchParams.get('code'), '706A0');
			assert.equal(url.searchParams.get('date'), day);
			return url.searchParams.has('pagination_key')
				? Response.json({
						data: [
							{
								Date: day,
								Code: '706A0',
								ProdCat: '011',
								CoName: '光金計器',
								CoNameEn: 'Kogane Instruments'
							}
						]
					})
				: Response.json({ data: [], pagination_key: 'next-fixture-page' });
		}
		return Response.json({
			data: [
				{ Date: day, Code: '706A0', O: 97, H: 103, L: 96, C: 102, Vo: 900, Va: 91235, AdjC: null }
			]
		});
	});
	assert.deepEqual(
		calls.map((url) => url.pathname),
		['/v2/equities/master', '/v2/equities/master', '/v2/equities/bars/daily']
	);
	assert.equal(calls[2].searchParams.get('code'), '706A0');
	assert.equal(preview.requests, 3);
	assert.equal(preview.firstSession, day);
	assert.equal(preview.rawVolumeBars, 1);
	assert.equal(preview.bars, 1);
	assert.match(preview.lastObservedAt ?? '', /^\d{4}-\d\d-\d\dT/);
});

test('rejects an invalid date, overlong history range and out-of-bounds call allowance', () => {
	assert.throws(
		() => marketPreviewRequest('eodhd', 'AAPL', '2026-02-30', '2026-03-02'),
		/range of up to 31 days/
	);
	assert.throws(
		() => marketPreviewRequest('eodhd', 'AAPL', '2026-02-01', '2026-04-01'),
		/range of up to 31 days/
	);
	assert.throws(
		() => marketPreviewRequest('eodhd', 'AAPL', '2026-02-01', '2026-02-02', '99'),
		/budget from 2 to 5/
	);
});

test('previews TOPIX using index bars without a listing call or traded volume', async () => {
	const day = '2026-08-19';
	const request = marketPreviewRequest('jquants', ' topix ', day, day, 2);
	assert.equal(request.symbol, 'TOPIX');
	const preview = await previewMarketHistory(request, 'synthetic-preview-key', async (input) => {
		const { pathname, searchParams } = new URL(String(input));
		assert.equal(pathname, '/v2/indices/bars/daily/topix');
		assert.deepEqual(Object.fromEntries(searchParams), { from: day, to: day });
		return Response.json({ data: [{ Date: day, O: 100, H: 103, L: 97, C: 102 }] });
	});
	assert.partialDeepStrictEqual(preview, {
		symbol: 'TOPIX',
		currency: 'JPY',
		requests: 1,
		bars: 1,
		firstSession: day,
		lastSession: day,
		rawVolumeBars: 0
	});
});

test('revalidates preview requests before fetching and accepts the EODHD market suffix', async () => {
	const request = marketPreviewRequest('eodhd', 'aapl.US', '2026-08-19', '2026-08-21');
	assert.equal(request.symbol, 'AAPL');
	assert.throws(
		() => marketPreviewRequest('eodhd', 'A__PL', '2026-08-19', '2026-08-21'),
		/valid EODHD ticker/
	);
	await assert.rejects(
		previewMarketHistory({ ...request, maxCalls: 6 }, 'synthetic-preview-key', async () => {
			assert.fail('An invalid request must not contact the provider');
		}),
		/budget from 2 to 5/
	);
});

test('previews EODHD index history within two calls and reports no share volume', async () => {
	const day = '2026-08-19';
	const request = marketPreviewRequest('eodhd', ' gspc.indx ', day, '2026-08-21');
	assert.equal(request.symbol, 'GSPC.INDX');
	const paths: string[] = [];
	const preview = await previewMarketHistory(request, 'synthetic-preview-key', async (input) => {
		const { pathname, searchParams } = new URL(String(input));
		paths.push(pathname);
		if (pathname === '/api/exchange-symbol-list/INDX') {
			assert.equal(searchParams.get('symbols'), 'GSPC');
			return Response.json([
				{
					Code: 'GSPC',
					Name: 'S&P 500 Index',
					Country: 'USA',
					Exchange: 'INDX',
					Currency: 'USD',
					Type: 'INDEX',
					Isin: 'US78378X1072'
				}
			]);
		}
		return Response.json([
			{ date: day, open: 100, high: 103, low: 97, close: 102, adjusted_close: 102 },
			{
				date: '2026-08-20',
				open: 102,
				high: 104,
				low: 99,
				close: 103,
				adjusted_close: 103,
				volume: 120_000_000
			}
		]);
	});
	assert.deepEqual(paths, ['/api/exchange-symbol-list/INDX', '/api/eod/GSPC.INDX']);
	assert.equal(preview.symbol, 'GSPC.INDX');
	assert.equal(preview.requests, 2);
	assert.equal(preview.bars, 2);
	assert.equal(preview.rawVolumeBars, 0);
});
