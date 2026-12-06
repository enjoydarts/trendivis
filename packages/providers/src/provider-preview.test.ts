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
