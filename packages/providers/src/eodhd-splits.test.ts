import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument } from '@trendivis/contracts';
import { createEodhdSplitReader } from './eodhd-splits.ts';

const apple: Instrument = {
	id: 'eodhd:US:AAPL',
	provider: 'eodhd',
	symbol: 'AAPL',
	name: 'Apple Inc',
	market: 'US',
	mic: 'XNAS',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'stock'
};
const from = '2020-08-31';
const to = '2021-08-02';
const availableAt = '2021-08-02T21:00:00.000Z';

test('reads a bounded EODHD split history and converts new/old ratios to price factors', async () => {
	const calls: Array<{ url: URL; init?: RequestInit }> = [];
	const read = createEodhdSplitReader({
		apiKey: 'test-key',
		now: () => new Date(availableAt),
		fetch: async (input, init) => {
			calls.push({ url: new URL(String(input)), init });
			return Response.json([
				{ date: to, split: '1.000000/8.000000' },
				{ date: from, split: '4.000000/1.000000' },
				{ date: '2021-01-27', split: '1.250000/0.500000' }
			]);
		}
	});

	assert.deepEqual(await read(apple, from, to), {
		instrumentId: apple.id,
		from,
		to,
		events: [
			{ session: from, priceFactor: 0.25 },
			{ session: '2021-01-27', priceFactor: 0.4 },
			{ session: to, priceFactor: 8 }
		],
		observedAt: availableAt,
		requests: 1
	});
	assert.equal(calls.length, 1);
	const [{ url, init }] = calls;
	assert.equal(url.origin, 'https://eodhd.com');
	assert.equal(url.pathname, '/api/splits/AAPL.US');
	assert.deepEqual(Object.fromEntries(url.searchParams), {
		api_token: 'test-key',
		fmt: 'json',
		from,
		to
	});
	assert.equal(init?.method, 'GET');
	assert.equal(init?.redirect, 'manual');
});

test('preserves a successful empty window for a US ETF', async () => {
	const read = createEodhdSplitReader({
		apiKey: 'test-key',
		fetch: async (input) => {
			assert.equal(new URL(String(input)).pathname, '/api/splits/VTI.US');
			return Response.json([]);
		}
	});
	const vti: Instrument = { ...apple, symbol: 'VTI', id: 'eodhd:US:VTI', asset: 'etf' };
	assert.deepEqual((await read(vti, from, from)).events, []);
});

test('rejects invalid dates or unrecognized instrument identities before requesting', async () => {
	let requests = 0;
	const read = createEodhdSplitReader({
		apiKey: 'test-key',
		fetch: async () => {
			requests++;
			return Response.json([]);
		}
	});
	for (const [start, end] of [
		['', to],
		['2020-02-30', to],
		['2020/08/31', to],
		[to, from]
	]) {
		await assert.rejects(read(apple, start, end), { code: 'invalid_request' });
	}
	for (const instrument of [
		{ ...apple, id: 'eodhd:INDX:GSPC', symbol: 'GSPC.INDX', asset: 'index' as const },
		{ ...apple, symbol: 'AAPL', id: 'eodhd:US:MSFT' },
		{ ...apple, market: 'JP' as const },
		{ ...apple, provider: 'jquants' as const },
		{ ...apple, symbol: '../../other', id: 'eodhd:US:../../other' }
	]) {
		await assert.rejects(read(instrument, from, to), { code: 'invalid_request' });
	}
	assert.equal(requests, 0);
});

test('rejects malformed ratios, invalid sessions, and duplicate split dates', async () => {
	const goodRow = { date: from, split: '4.000000/1.000000' };
	for (const payload of [
		{ events: [] },
		[null],
		[goodRow, goodRow],
		[goodRow, { ...goodRow, split: '2/1' }],
		[{ ...goodRow, date: '2020-08-30' }],
		[{ ...goodRow, date: '2021-08-03' }],
		[{ ...goodRow, date: '2021-02-29' }],
		...[
			null,
			4,
			'0/1',
			'1/0',
			'4/-1',
			'4:1',
			'4/1/2',
			'4/1e0',
			'4/1\n',
			`${'9'.repeat(309)}/1`
		].map((split) => [{ ...goodRow, split }])
	]) {
		const read = createEodhdSplitReader({
			apiKey: 'test-key',
			fetch: async () => Response.json(payload)
		});
		await assert.rejects(read(apple, from, to), { code: 'invalid_response' });
	}
});

test('fails closed on denied access and exhausts the request budget without retrying', async () => {
	let requests = 0;
	const read = createEodhdSplitReader({
		apiKey: 'test-key',
		maxCalls: 1,
		fetch: async () => {
			requests++;
			return new Response('test-key', { status: 403 });
		}
	});
	await assert.rejects(read(apple, from, to), {
		code: 'authentication',
		status: 403,
		message: 'Provider denied the request'
	});
	await assert.rejects(read(apple, from, to), { code: 'budget_exhausted' });
	assert.equal(requests, 1);
});

test('rejects missing credentials and an invalid observation clock', async () => {
	assert.throws(() => createEodhdSplitReader({ apiKey: ' ' }), { code: 'invalid_request' });
	const read = createEodhdSplitReader({
		apiKey: 'test-key',
		now: () => new Date(NaN),
		fetch: async () => Response.json([])
	});
	await assert.rejects(read(apple, from, to), { code: 'invalid_request' });
});
