import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postMarketConnection } from '../../apps/web/src/lib/server/market-connection.ts';

const authOrigin = new URL('http://localhost:5173');
const localOwner = {
	authOrigin,
	fixtureMode: 'enabled',
	clientAddress: '127.0.0.1',
	signedIn: true
};
const day = '2026-08-19';
const apiKey = 'synthetic-market-connection-test-key';
const payload = { provider: 'jquants', symbol: '706a', from: day, to: day, apiKey };
const unavailableFetch: typeof fetch = async () => {
	assert.fail('The request must be rejected before contacting the provider');
};

function request(body: string, origin = authOrigin.origin) {
	return new Request(new URL('/api/v1/market-connection', authOrigin), {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin },
		body
	});
}

test('market connection requires the owner session even in unauthenticated fixture mode', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify(payload)),
		{ ...localOwner, authOrigin: null, signedIn: false },
		unavailableFetch
	);
	assert.equal(response.status, 401);
});

test('market connection refuses a foreign request origin and a non-loopback client', async () => {
	const data = JSON.stringify(payload);
	const foreignOrigin = await postMarketConnection(
		request(data, 'https://foreign.example'),
		localOwner,
		unavailableFetch
	);
	assert.equal(foreignOrigin.status, 403);
	assert.partialDeepStrictEqual(await foreignOrigin.json(), { error: { code: 'invalid_origin' } });
	const remoteClient = await postMarketConnection(
		request(data),
		{ ...localOwner, clientAddress: '192.0.2.123' },
		unavailableFetch
	);
	assert.equal(remoteClient.status, 403);
	assert.partialDeepStrictEqual(await remoteClient.json(), {
		error: { code: 'market_connection_unavailable' }
	});
});

test('market connection rejects oversized JSON before contacting a provider', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify({ ...payload, ignored: ' '.repeat(8_192) })),
		localOwner,
		unavailableFetch
	);
	assert.equal(response.status, 400);
	assert.partialDeepStrictEqual(await response.json(), { error: { code: 'invalid_request' } });
});

test('market connection returns only the summary for the requested provider', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify(payload)),
		localOwner,
		async (input, init) => {
			assert.equal(new Headers(init?.headers).get('x-api-key'), apiKey);
			const { origin, pathname } = new URL(String(input));
			assert.equal(origin, 'https://api.jquants.com');
			if (pathname === '/v2/equities/master') {
				return Response.json({
					data: [{ Date: day, Code: '706A0', ProdCat: '011', CoName: '模擬銘柄', CoNameEn: 'Test' }]
				});
			}
			assert.equal(pathname, '/v2/equities/bars/daily');
			return Response.json({
				data: [{ Date: day, Code: '706A0', O: 97, H: 103, L: 96, C: 102, Vo: 900, Va: 91_235 }]
			});
		}
	);
	assert.equal(response.status, 200);
	const result = await response.json();
	assert.ok(result && typeof result === 'object' && 'lastObservedAt' in result);
	const { lastObservedAt, ...summary } = result;
	assert.ok(typeof lastObservedAt === 'string');
	assert.equal(lastObservedAt, new Date(lastObservedAt).toISOString());
	assert.deepEqual(summary, {
		provider: 'jquants',
		symbol: '706A0',
		currency: 'JPY',
		requests: 2,
		bars: 1,
		firstSession: day,
		lastSession: day,
		rawVolumeBars: 1
	});
});

test('market connection sanitizes vendor failures before returning them', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify({ ...payload, provider: 'eodhd', symbol: 'AAPL' })),
		localOwner,
		async (input) => {
			throw new Error(String(input));
		}
	);
	assert.equal(response.status, 502);
	const body = await response.text();
	assert.equal(JSON.parse(body).error.code, 'provider_transport_error');
	assert.doesNotMatch(body, /synthetic-market-connection-test-key|https:\/\//);
});
