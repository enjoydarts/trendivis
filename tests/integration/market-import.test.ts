import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postMarketImport } from '../../apps/web/src/lib/server/market-import.ts';

const authOrigin = new URL('https://trendivis.example.test');
const apiKey = 'synthetic-import-key';
const day = '2026-08-19';
const payload = { provider: 'eodhd', symbol: 'AAPL.US', from: day, to: day };
const owner: Parameters<typeof postMarketImport>[1] = {
	authOrigin,
	passkeySession: { tokenHash: 'synthetic-token-hash', issuedAt: Date.now() },
	vault: { read: async () => apiKey },
	budget: {
		reserve: async (provider, cap) => {
			const date = new Date().toISOString();
			return {
				id: 'synthetic-reservation',
				provider,
				cap,
				day: date.slice(0, 10),
				month: date.slice(0, 7)
			};
		},
		settle: async () => undefined
	},
	store: { save: async () => assert.fail('Unexpected import write') }
};

function request(body: unknown, origin = authOrigin.origin) {
	return new Request(new URL('/api/v1/market-import', authOrigin), {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin },
		body: JSON.stringify(body)
	});
}

const unexpectedFetch: typeof fetch = async () => {
	assert.fail('Unexpected provider request');
};
const appleListing = [
	{ Code: 'AAPL', Name: 'Apple Inc', Exchange: 'NASDAQ', Currency: 'USD', Type: 'Common Stock' }
];

test('hosted market imports require the owner and exact browser origin', async () => {
	const anonymous = await postMarketImport(
		request(payload),
		{ ...owner, passkeySession: null },
		unexpectedFetch
	);
	assert.equal(anonymous.status, 401);
	const crossOrigin = await postMarketImport(
		request(payload, 'https://foreign.example.test'),
		owner,
		unexpectedFetch
	);
	assert.equal(crossOrigin.status, 403);
});

test('market imports reject credentials and provider overrides in the request body', async () => {
	for (const override of [
		{ apiKey: 'supplied-key' },
		{ endpoint: 'https://foreign.example.test' }
	]) {
		const response = await postMarketImport(
			request({ ...payload, ...override }),
			owner,
			unexpectedFetch
		);
		assert.equal(response.status, 400);
	}
});

test('market imports require a saved credential before fetching or writing', async () => {
	const response = await postMarketImport(
		request(payload),
		{ ...owner, vault: { read: async () => null } },
		unexpectedFetch
	);
	assert.equal(response.status, 409);
	assert.partialDeepStrictEqual(await response.json(), {
		error: { code: 'provider_not_configured' }
	});
});

test('market imports persist daily bars and return a summary without the credential or bar values', async () => {
	let writes = 0;
	const response = await postMarketImport(
		request(payload),
		{
			...owner,
			store: {
				save: async ({ instrument, bars, from, to, observedAt, requests }) => {
					writes++;
					assert.partialDeepStrictEqual(instrument, {
						provider: 'eodhd',
						symbol: 'AAPL',
						market: 'US'
					});
					assert.equal(from, day);
					assert.equal(to, day);
					assert.equal(requests, 2);
					assert.equal(new Date(observedAt).toISOString(), observedAt);
					assert.equal(bars.length, 1);
					assert.partialDeepStrictEqual(bars[0], {
						session: day,
						open: 100,
						close: 105,
						volume: 3500,
						volumeBasis: 'split_adjusted'
					});
					return {
						id: 'import-test',
						instrument,
						from,
						to,
						requests,
						observedAt,
						received: 1,
						stored: 1,
						duplicates: 0
					};
				}
			}
		},
		async (input) => {
			const url = new URL(String(input));
			assert.equal(url.origin, 'https://eodhd.com');
			assert.equal(url.searchParams.get('api_token'), apiKey);
			if (url.pathname === '/api/exchange-symbol-list/US') {
				assert.equal(url.searchParams.get('symbols'), 'AAPL');
				return Response.json(appleListing);
			}
			assert.equal(url.pathname, '/api/eod/AAPL.US');
			assert.equal(url.searchParams.get('period'), 'd');
			return Response.json([
				{ date: day, open: 100, high: 107, low: 99, close: 105, volume: 3500, adjusted_close: 103 }
			]);
		}
	);
	assert.equal(response.status, 200);
	assert.equal(writes, 1);
	const text = await response.text();
	assert.ok(!text.includes(apiKey));
	assert.ok(!text.includes('"close":105'));
	assert.partialDeepStrictEqual(JSON.parse(text), { id: 'import-test', received: 1, stored: 1 });
});

test('an empty daily response is recorded as a completed import with zero bars', async () => {
	const response = await postMarketImport(
		request(payload),
		{
			...owner,
			store: {
				save: async ({ instrument, bars, from, to, observedAt, requests }) => {
					assert.deepEqual(bars, []);
					return {
						id: 'empty-import',
						instrument,
						from,
						to,
						requests,
						observedAt,
						received: 0,
						stored: 0,
						duplicates: 0
					};
				}
			}
		},
		async (input) =>
			Response.json(new URL(String(input)).pathname.endsWith('/US') ? appleListing : [])
	);
	assert.equal(response.status, 200);
	assert.partialDeepStrictEqual(await response.json(), {
		id: 'empty-import',
		received: 0,
		stored: 0,
		duplicates: 0
	});
});

test('an owner can import paginated TOPIX data and settle the exact provider call count', async () => {
	const nextDay = '2026-08-20';
	let spent = 0;
	const response = await postMarketImport(
		request({ provider: 'jquants', symbol: 'TOPIX', from: day, to: nextDay, maxCalls: 2 }),
		{
			...owner,
			budget: {
				reserve: owner.budget!.reserve,
				settle: async ({ provider, cap }, calls) => {
					assert.equal(provider, 'jquants');
					assert.equal(cap, 2);
					spent = calls;
				}
			},
			store: {
				save: async ({ instrument, bars, from, to, observedAt, requests }) => {
					assert.equal(instrument.id, 'jquants:TOPIX');
					assert.equal(instrument.asset, 'index');
					assert.equal(requests, 2);
					assert.deepEqual(
						bars.map(({ session, basis, volume }) => ({ session, basis, volume })),
						[
							{ session: day, basis: 'raw', volume: null },
							{ session: nextDay, basis: 'raw', volume: null }
						]
					);
					return {
						id: 'topix-import',
						instrument,
						from,
						to,
						requests,
						observedAt,
						received: 2,
						stored: 2,
						duplicates: 0
					};
				}
			}
		},
		async (input, init) => {
			assert.equal(new Headers(init?.headers).get('x-api-key'), apiKey);
			const url = new URL(String(input));
			assert.equal(url.pathname, '/v2/indices/bars/daily/topix');
			assert.equal(url.searchParams.get('from'), day);
			assert.equal(url.searchParams.get('to'), nextDay);
			assert.equal(url.searchParams.has('code'), false);
			const row = { O: 100, H: 110, L: 95, C: 108 };
			return url.searchParams.get('pagination_key') === 'next'
				? Response.json({ data: [{ ...row, Date: nextDay }] })
				: Response.json({ data: [{ ...row, Date: day }], pagination_key: 'next' });
		}
	);
	assert.equal(response.status, 200);
	assert.equal(spent, 2);
	assert.partialDeepStrictEqual(await response.json(), {
		id: 'topix-import',
		requests: 2,
		stored: 2
	});
});

test('a paginated import that exhausts its call budget writes no partial records', async () => {
	let calls = 0;
	let writes = 0;
	const response = await postMarketImport(
		request({ ...payload, provider: 'jquants', symbol: '72030', maxCalls: 2 }),
		{
			...owner,
			store: {
				save: async () => {
					writes++;
					assert.fail('The import is incomplete');
				}
			}
		},
		async (input, init) => {
			calls++;
			assert.equal(new Headers(init?.headers).get('x-api-key'), apiKey);
			const url = new URL(String(input));
			assert.equal(url.searchParams.get('code'), '72030');
			if (url.pathname.endsWith('/master')) {
				return Response.json({
					data: [{ Date: day, Code: '72030', ProdCat: '011', CoName: 'トヨタ', CoNameEn: 'Toyota' }]
				});
			}
			return Response.json({
				data: [{ Date: day, Code: '72030', O: 100, H: 110, L: 95, C: 108, Vo: 3000, Va: 300_000 }],
				pagination_key: 'next-example-page'
			});
		}
	);
	assert.equal(response.status, 422);
	assert.partialDeepStrictEqual(await response.json(), {
		error: { code: 'provider_budget_exhausted' }
	});
	assert.equal(calls, 2);
	assert.equal(writes, 0);
});
