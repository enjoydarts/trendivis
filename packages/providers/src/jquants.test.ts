import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument } from '@trendivis/contracts';
import { createJQuantsProvider, jQuantsIssueCode } from './jquants.ts';

const date = '2026-05-12';
const observation = new Date('2026-05-14T12:00:00.000Z');
const baseCode = '706A0';
const testKey = 'synthetic-jquants-key';

function master(Code = baseCode, ProdCat = '011') {
	return {
		Date: date,
		Code,
		ProdCat,
		Mkt: '0111',
		S33: '0050',
		CoName: '試験工業',
		CoNameEn: 'Example Industries'
	};
}

function price(Code = baseCode, Date = date) {
	return { Date, Code, O: 125, H: 128, L: 122, C: 126, Vo: 800, Va: 100400, AdjC: 63 };
}

function provider(bodies: unknown[], maxCalls = 5, observedAt = observation) {
	const requests: URL[] = [];
	const fetch: typeof globalThis.fetch = async (input, options) => {
		assert.equal(new Headers(options?.headers).get('x-api-key'), testKey);
		const url = new URL(input.toString());
		assert.equal(url.origin, 'https://api.jquants.com');
		assert.equal(url.searchParams.has('api_key'), false);
		requests.push(url);
		assert.ok(requests.length <= bodies.length, 'unexpected vendor call');
		const response = bodies[requests.length - 1];
		return response instanceof Response ? response : Response.json(response);
	};
	return {
		client: createJQuantsProvider({ apiKey: testKey, fetch, maxCalls, now: () => observedAt }),
		requests
	};
}

const instrument: Instrument = {
	id: 'jquants:706A0',
	provider: 'jquants',
	symbol: '706A0',
	name: 'Example Industries',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};

test('master pages preserve names, listed stock classes, ETFs and alphanumeric codes', async () => {
	const { client, requests } = provider([
		{
			data: [master(), master('83011', '011'), master('89730', '013')],
			pagination_key: 'opaque+/='
		},
		{ data: [master('13060', '014'), { ...master('99990'), CoNameEn: '' }], pagination_key: '' }
	]);
	const first = await client.instruments();
	assert.equal(first.cursor, 'opaque+/=');
	assert.deepEqual(first.items[0], {
		...instrument,
		localizedNames: { en: 'Example Industries', ja: '試験工業' },
		jquants: { prodCat: '011', marketCode: '0111', s33Code: '0050' }
	});
	assert.deepEqual(
		first.items.map(({ id }) => id),
		['jquants:706A0', 'jquants:83011']
	);
	const second = await client.instruments(first.cursor);
	assert.equal(second.cursor, undefined);
	assert.equal(second.items[0].asset, 'etf');
	assert.equal(second.items[0].jquants?.prodCat, '014');
	assert.equal(second.items[1].name, '試験工業');
	assert.deepEqual(second.items[1].localizedNames, { ja: '試験工業' });
	assert.deepEqual(
		requests.map((url) => [url.pathname, url.searchParams.get('pagination_key')]),
		[
			['/v2/equities/master', null],
			['/v2/equities/master', 'opaque+/=']
		]
	);
	await assert.rejects(client.instruments(''), { code: 'invalid_request' });
	assert.equal(requests.length, 2);
	assert.equal((await client.capabilities()).publicDisplay, false);
	assert.equal(jQuantsIssueCode('706A'), '706A0');
	assert.equal(jQuantsIssueCode('706A1'), '706A1');
	assert.throws(() => jQuantsIssueCode('0706A0'), /issue code/i);
});

test('finds a historical listing by exact requested code and date across pages', async () => {
	const { client, requests } = provider([
		{ data: [], pagination_key: 'next' },
		{ data: [master()], pagination_key: '' },
		{ data: [master('706A1')] },
		{ data: [], pagination_key: '' }
	]);
	assert.equal((await client.instrument('706A', date))?.id, 'jquants:706A0');
	assert.equal((await client.instrument('706A1', date))?.id, 'jquants:706A1');
	assert.equal(await client.instrument('99990', date), null);
	assert.deepEqual(
		requests.map((url) => [url.pathname, Object.fromEntries(url.searchParams)]),
		[
			['/v2/equities/master', { code: '706A0', date }],
			['/v2/equities/master', { code: '706A0', date, pagination_key: 'next' }],
			['/v2/equities/master', { code: '706A1', date }],
			['/v2/equities/master', { code: '99990', date }]
		]
	);
});

test('loads TOPIX from the dedicated paginated index endpoint and keeps stable raw revisions', async () => {
	const nextDay = '2026-05-13';
	const first = { Date: date, O: 125, H: 128, L: 122, C: 126 };
	const second = { ...first, Date: nextDay, C: 127 };
	const { client, requests } = provider([
		{ data: [second], pagination_key: 'opaque+/=' },
		{ data: [first] }
	]);
	const index = await client.instrument(' topix ', date);
	assert.ok(index);
	assert.partialDeepStrictEqual(index, {
		id: 'jquants:TOPIX',
		symbol: 'TOPIX',
		provider: 'jquants',
		market: 'JP',
		currency: 'JPY',
		asset: 'index'
	});
	assert.equal(requests.length, 0);
	assert.throws(() => jQuantsIssueCode('TOPIX'), /issue code/i);
	const bars = await client.bars(index, date, nextDay);
	assert.deepEqual(
		bars.map(({ session }) => session),
		[date, nextDay]
	);
	assert.deepEqual(bars[0], {
		session: date,
		open: 125,
		high: 128,
		low: 122,
		close: 126,
		volume: null,
		availableAt: observation.toISOString(),
		adjustedClose: null,
		basis: 'raw',
		revision: bars[0].revision
	});
	assert.match(bars[0].revision, /^jquants-v2-[a-f0-9]{64}$/);
	const later = new Date('2026-05-15T12:00:00.000Z');
	const corrected = await provider(
		[{ data: [first, { ...second, C: 128 }] }],
		5,
		later
	).client.bars(index, date, nextDay);
	assert.equal(corrected[0].availableAt, later.toISOString());
	assert.equal(corrected[0].revision, bars[0].revision);
	assert.notEqual(corrected[1].revision, bars[1].revision);
	assert.deepEqual(
		requests.map((url) => [url.pathname, Object.fromEntries(url.searchParams)]),
		[
			['/v2/indices/bars/daily/topix', { from: date, to: nextDay }],
			['/v2/indices/bars/daily/topix', { from: date, to: nextDay, pagination_key: 'opaque+/=' }]
		]
	);
});

test('rejects invalid TOPIX rows, duplicate sessions, and pagination beyond the call budget', async () => {
	const row = { Date: date, O: 125, H: 128, L: 122, C: 126 };
	const index = await provider([]).client.instrument('TOPIX', date);
	assert.ok(index);
	for (const data of [
		[{ ...row, Date: '2026-05-13' }],
		[{ ...row, H: null }],
		[{ ...row, L: 127 }],
		[row, row]
	]) {
		await assert.rejects(provider([{ data }]).client.bars(index, date, date), {
			code: 'invalid_response'
		});
	}
	await assert.rejects(
		provider([{ data: [row], pagination_key: 'more' }, { data: [row] }]).client.bars(
			index,
			date,
			date
		),
		{ code: 'invalid_response', message: /duplicate/i }
	);
	const bounded = provider([{ data: [], pagination_key: 'more' }], 1);
	await assert.rejects(bounded.client.bars(index, date, date), { code: 'budget_exhausted' });
	assert.equal(bounded.requests.length, 1);
});

test('rejects a substituted listing date or issue code and enforces the lookup request budget', async () => {
	await assert.rejects(provider([{ data: [master('706A1')] }]).client.instrument('706A', date), {
		code: 'invalid_response',
		message: /issue code/i
	});
	await assert.rejects(
		provider([{ data: [{ ...master(), Date: '2026-05-13' }] }]).client.instrument('706A', date),
		{ code: 'invalid_response', message: /date/i }
	);
	const invalid = provider([]);
	await assert.rejects(invalid.client.instrument('706A', '2026-02-30'), {
		code: 'invalid_request'
	});
	assert.equal(invalid.requests.length, 0);
	const bounded = provider([{ data: [], pagination_key: 'next' }], 1);
	await assert.rejects(bounded.client.instrument('706A', date), { code: 'budget_exhausted' });
	assert.equal(bounded.requests.length, 1);
});

test('history uses complete raw prices, recorded observation time and deterministic revisions', async () => {
	const noTrade = {
		...price(baseCode, '2026-05-11'),
		O: null,
		H: null,
		L: null,
		C: null,
		Vo: null,
		Va: null,
		AdjC: null
	};
	const { client, requests } = provider([
		{ data: [price(), noTrade], pagination_key: 'second' },
		{ data: [price(baseCode, '2026-05-08')] },
		{ data: [{ ...price(), AdjC: 64 }] },
		{ data: [{ ...price(), C: 127 }] }
	]);
	const bars = await client.bars(instrument, '2026-05-08', date);
	assert.deepEqual(
		bars.map(({ session }) => session),
		['2026-05-08', date]
	);
	assert.deepEqual(
		{ ...bars[1], revision: undefined },
		{
			session: date,
			open: 125,
			high: 128,
			low: 122,
			close: 126,
			volume: 800,
			availableAt: observation.toISOString(),
			adjustedClose: null,
			basis: 'raw',
			revision: undefined
		}
	);
	assert.equal(
		bars[1].revision,
		'jquants-v2-dcaa48a5e9515172895a6da83eb820cf594d1fbe4fef4cb74e7829899fdce0e5'
	);
	assert.equal((await client.bars(instrument, date, date))[0].revision, bars[1].revision);
	assert.notEqual((await client.bars(instrument, date, date))[0].revision, bars[1].revision);
	assert.deepEqual(Object.fromEntries(requests[0].searchParams), {
		code: baseCode,
		from: '2026-05-08',
		to: date
	});
	assert.equal(requests[0].pathname, '/v2/equities/bars/daily');
	assert.equal(requests[1].searchParams.get('pagination_key'), 'second');
	await assert.rejects(client.bars({ ...instrument, symbol: '706A1' }, date, date), /instrument/i);
	await assert.rejects(
		client.bars({ ...instrument, id: 'jquants:BAD', symbol: 'BAD' }, date, date),
		/instrument/i
	);
	await assert.rejects(client.bars(instrument, '2026-02-30', date), /range/i);
	await assert.rejects(client.bars(instrument, '2000-01-01', date), /range/i);
	assert.equal(requests.length, 4);
});

test('tracks adjustment corrections separately from raw OHLCV and retroactive vendor prices', async () => {
	const split = {
		...price(),
		AdjFactor: 0.5,
		ExRT: '1',
		AdjO: 62.5,
		AdjH: 64,
		AdjL: 61,
		AdjVo: 1600
	};
	const { client } = provider([
		{ data: [split] },
		{ data: [{ ...split, AdjC: 64, AdjVo: 1700 }] },
		{ data: [{ ...split, AdjFactor: 0.25 }] },
		{ data: [{ ...split, ExRT: '3' }] }
	]);
	const [initial] = await client.bars(instrument, date, date);
	const [recalculated] = await client.bars(instrument, date, date);
	const [correctedFactor] = await client.bars(instrument, date, date);
	const [correctedType] = await client.bars(instrument, date, date);
	assert.deepEqual(initial.adjustment, { factor: 0.5, kind: 'split' });
	assert.deepEqual(initial, recalculated);
	assert.notEqual(initial.revision, correctedFactor.revision);
	assert.notEqual(initial.revision, correctedType.revision);
	assert.deepEqual(correctedType.adjustment, { factor: 0.5, kind: 'rights_issue' });
	const { open, high, low, close, volume, basis, adjustedClose } = initial;
	assert.deepEqual(
		{ open, high, low, close, volume, basis, adjustedClose },
		{
			open: 125,
			high: 128,
			low: 122,
			close: 126,
			volume: 800,
			basis: 'raw',
			adjustedClose: null
		}
	);
});

test('does not infer a corporate-action type or synthesize a missing adjustment factor', async () => {
	for (const [AdjFactor, ExRT, adjustment] of [
		[1, null, { factor: 1, kind: 'none' }],
		[1, undefined, { factor: 1, kind: 'none' }],
		[2, '2', { factor: 2, kind: 'reverse_split' }],
		[0.8, null, { factor: 0.8, kind: 'unknown' }],
		[0.8, '4', { factor: 0.8, kind: 'unknown' }],
		[1, 'invalid', { factor: 1, kind: 'unknown' }],
		[null, '3', undefined]
	] as const) {
		const { client } = provider([{ data: [{ ...price(), AdjFactor, ExRT }] }]);
		const [bar] = await client.bars(instrument, date, date);
		assert.deepEqual(bar.adjustment, adjustment);
	}
});

test('daily pages join to the master from the requested session and reuse metadata', async () => {
	const { client, requests } = provider([
		{ data: [{ ...price(), AdjFactor: 0.9, ExRT: '3' }], pagination_key: 'more' },
		{ data: [master()], pagination_key: 'master-more' },
		{ data: [master('13060', '014'), master('89730', '013')] },
		{ data: [price('13060'), price('89730')] }
	]);
	const first = await client.dailyBatch(date);
	assert.equal(first.items[0].instrument.symbol, baseCode);
	assert.equal(first.items[0].bar.session, date);
	assert.deepEqual(first.items[0].bar.adjustment, { factor: 0.9, kind: 'rights_issue' });
	const second = await client.dailyBatch(date, first.cursor);
	assert.deepEqual(
		second.items.map(({ instrument }) => instrument.symbol),
		['13060']
	);
	assert.deepEqual(
		requests.map((url) => [
			url.pathname,
			url.searchParams.get('date'),
			url.searchParams.get('pagination_key')
		]),
		[
			['/v2/equities/bars/daily', date, null],
			['/v2/equities/master', date, null],
			['/v2/equities/master', date, 'master-more'],
			['/v2/equities/bars/daily', date, 'more']
		]
	);
});

test('dated master pages preserve excluded codes and resume through empty pages', async () => {
	const { client, requests } = provider([
		{ data: [master(), master('89730', '013')], pagination_key: 'master+/=' },
		{ data: [], pagination_key: 'empty-next' },
		{ data: [master('13060', '014')], pagination_key: '' }
	]);
	const first = await client.datedMasterPage(date);
	assert.equal(requests.length, 1);
	assert.deepEqual(first, {
		items: [
			{
				code: baseCode,
				instrument: {
					...instrument,
					localizedNames: { en: 'Example Industries', ja: '試験工業' },
					jquants: { prodCat: '011', marketCode: '0111', s33Code: '0050' }
				}
			},
			{ code: '89730', instrument: null }
		],
		cursor: 'master+/='
	});
	const second = await client.datedMasterPage(date, first.cursor);
	assert.deepEqual(second, { items: [], cursor: 'empty-next' });
	const third = await client.datedMasterPage(date, second.cursor);
	assert.equal(third.cursor, undefined);
	assert.equal(third.items[0].instrument?.asset, 'etf');
	assert.deepEqual(
		requests.map((url) => [url.pathname, Object.fromEntries(url.searchParams)]),
		[
			['/v2/equities/master', { date }],
			['/v2/equities/master', { date, pagination_key: 'master+/=' }],
			['/v2/equities/master', { date, pagination_key: 'empty-next' }]
		]
	);
});

test('daily price pages count no-trade rows and normalize raw bars in one request per page', async () => {
	const noTrade = { ...price('89730'), O: null, H: null, L: null, C: null, Vo: null, Va: null };
	const { client, requests } = provider(
		[
			{ data: [{ ...price(), AdjFactor: 0.5, ExRT: '1' }, noTrade], pagination_key: 'prices+/=' },
			{ data: [] }
		],
		2
	);
	const first = await client.dailyPricePage(date);
	assert.equal(requests.length, 1);
	assert.equal(first.skipped, 1);
	assert.equal(first.cursor, 'prices+/=');
	assert.equal(first.items.length, 1);
	const { code, bar } = first.items[0];
	assert.equal(code, baseCode);
	assert.deepEqual(
		{ ...bar, revision: undefined },
		{
			session: date,
			open: 125,
			high: 128,
			low: 122,
			close: 126,
			volume: 800,
			availableAt: observation.toISOString(),
			adjustedClose: null,
			basis: 'raw',
			adjustment: { factor: 0.5, kind: 'split' },
			revision: undefined
		}
	);
	assert.match(bar.revision, /^jquants-v2-[a-f0-9]{64}$/);
	assert.deepEqual(await client.dailyPricePage(date, first.cursor), { items: [], skipped: 0 });
	assert.deepEqual(
		requests.map((url) => [url.pathname, Object.fromEntries(url.searchParams)]),
		[
			['/v2/equities/bars/daily', { date }],
			['/v2/equities/bars/daily', { date, pagination_key: 'prices+/=' }]
		]
	);
	await assert.rejects(client.datedMasterPage(date), { code: 'budget_exhausted' });
});

test('resumable pages reject invalid requests, malformed rows, and stalled pagination', async () => {
	const { client, requests } = provider([]);
	await assert.rejects(client.datedMasterPage('2026-02-30'), { code: 'invalid_request' });
	await assert.rejects(client.dailyPricePage('2026-02-30'), { code: 'invalid_request' });
	await assert.rejects(client.dailyPricePage(date, ' '), { code: 'invalid_request' });
	assert.equal(requests.length, 0);
	await assert.rejects(
		provider([{ data: [{ ...master(), Date: '2026-05-13' }] }]).client.datedMasterPage(date),
		{ code: 'invalid_response', message: /date/i }
	);
	await assert.rejects(
		provider([{ data: [price(baseCode, '2026-05-13')] }]).client.dailyPricePage(date),
		{ code: 'invalid_response', message: /session/i }
	);
	await assert.rejects(provider([{ data: [price('706a0')] }]).client.dailyPricePage(date), {
		code: 'invalid_response',
		message: /issue code/i
	});
	await assert.rejects(provider([{ data: [price(), price()] }]).client.dailyPricePage(date), {
		code: 'invalid_response',
		message: /duplicate/i
	});
	await assert.rejects(
		provider([{ data: [], pagination_key: 'repeat' }]).client.dailyPricePage(date, 'repeat'),
		{ code: 'invalid_response', message: /pagination/i }
	);
});

test('resumable pages preserve upstream HTTP failures for the caller', async () => {
	const { client, requests } = provider([
		new Response(testKey, { status: 429 }),
		new Response(testKey, { status: 403 }),
		new Response(testKey, { status: 503 })
	]);
	await assert.rejects(client.datedMasterPage(date), { code: 'rate_limited', status: 429 });
	await assert.rejects(client.dailyPricePage(date, 'resume'), {
		code: 'authentication',
		status: 403
	});
	await assert.rejects(client.dailyPricePage(date, 'resume'), { code: 'http_error', status: 503 });
	assert.equal(requests.length, 3);
});

test('invalid data and repeated pagination fail without returning a partial history', async () => {
	const cases = [
		[{ data: [{ ...price(), C: null }] }, /ohlcv/i],
		[{ data: [{ ...price(), AdjFactor: 0 }] }, /adjustment factor/i],
		[{ data: [{ ...price(), AdjFactor: '0.5' }] }, /adjustment factor/i],
		[{ data: [price('706A1')] }, /issue code/i],
		[{ data: [price(baseCode, '2026-05-11')] }, /date range/i],
		[{ data: [price(), price()] }, /duplicate/i],
		[{ data: [], pagination_key: 1 }, /pagination/i]
	] as const;
	for (const [body, message] of cases) {
		await assert.rejects(provider([body]).client.bars(instrument, date, date), message);
	}
	const { client, requests } = provider([
		{ data: [price()], pagination_key: 'repeat' },
		{ data: [], pagination_key: 'repeat' }
	]);
	await assert.rejects(client.bars(instrument, date, date), /pagination/i);
	assert.equal(requests.length, 2);
});

test('empty daily responses avoid needless master requests and vendor call budgets bound pagination', async () => {
	const empty = provider([{ data: [] }]);
	assert.deepEqual(await empty.client.dailyBatch(date), { items: [] });
	assert.equal(empty.requests.length, 1);

	const bounded = provider([{ data: [price()], pagination_key: 'second' }], 1);
	await assert.rejects(bounded.client.bars(instrument, date, date), /budget|limit/i);
	assert.equal(bounded.requests.length, 1);

	const limited = provider([new Response(testKey, { status: 429 })]);
	await assert.rejects(limited.client.instruments(), (error: unknown) => {
		assert.match(String(error), /429|rate.limit/i);
		assert.ok(!String(error).includes(testKey));
		return true;
	});
	assert.equal(limited.requests.length, 1);
});
