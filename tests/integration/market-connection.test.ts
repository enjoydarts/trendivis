import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	isPrivateMarketOperationsOwnerPath,
	privateOwnerPageTarget
} from '../../apps/web/src/lib/server/auth.ts';
import { postMarketConnection } from '../../apps/web/src/lib/server/market-connection.ts';

const authOrigin = new URL('https://trendivis.example.test');
const apiKey = 'synthetic-market-connection-test-key';
const owner = {
	authOrigin,
	passkeySession: { tokenHash: 'synthetic-session-hash', issuedAt: Date.now() },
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
	vault: {
		read: async () => apiKey,
		save: async () => assert.fail('Unexpected vault write'),
		remove: async () => assert.fail('Unexpected vault removal')
	}
} satisfies Parameters<typeof postMarketConnection>[1];
const day = '2026-08-19';
const payload = { action: 'check', provider: 'jquants', symbol: '706a', from: day, to: day };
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

test('the hosted owner can save a market key without contacting a provider', async () => {
	const input = request(JSON.stringify({ action: 'save', provider: 'jquants', apiKey }));
	const url = new URL(input.url);
	assert.equal(isPrivateMarketOperationsOwnerPath('POST', url), true);
	assert.equal(isPrivateMarketOperationsOwnerPath('GET', url), false);

	let saved = false;
	const response = await postMarketConnection(
		input,
		{
			...owner,
			vault: {
				...owner.vault,
				save: async (provider, receivedKey) => {
					assert.equal(provider, 'jquants');
					assert.equal(receivedKey, apiKey);
					saved = true;
				}
			}
		},
		unavailableFetch
	);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });
	assert.equal(saved, true);
});

test('request limits are part of the hosted owner workspace', () => {
	const url = new URL('/market-data/budget', authOrigin);
	assert.equal(isPrivateMarketOperationsOwnerPath('GET', url), true);
	assert.equal(isPrivateMarketOperationsOwnerPath('POST', url), true);
});

test('native market data resumes after sign-in when renewal is enabled', () => {
	const url = new URL('/market-data', authOrigin);
	assert.equal(isPrivateMarketOperationsOwnerPath('GET', url), false);
	assert.equal(privateOwnerPageTarget('/market-data'), null);
	assert.equal(isPrivateMarketOperationsOwnerPath('GET', url, true), true);
	assert.equal(privateOwnerPageTarget('/market-data', true), '/market-data');
	assert.equal(privateOwnerPageTarget('//external.example/market-data', true), null);
});

test('market connection requires the owner session even in unauthenticated fixture mode', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify(payload)),
		{ ...owner, authOrigin: null, passkeySession: null },
		unavailableFetch
	);
	assert.equal(response.status, 401);
});

test('market connection refuses requests outside the configured origin', async () => {
	const data = JSON.stringify(payload);
	const foreignOrigin = await postMarketConnection(
		request(data, 'https://foreign.example'),
		owner,
		unavailableFetch
	);
	assert.equal(foreignOrigin.status, 403);
	assert.partialDeepStrictEqual(await foreignOrigin.json(), { error: { code: 'invalid_origin' } });
	const wrongInstallation = await postMarketConnection(
		request(data),
		{ ...owner, authOrigin: new URL('https://alternate.example.test') },
		unavailableFetch
	);
	assert.equal(wrongInstallation.status, 403);
	assert.partialDeepStrictEqual(await wrongInstallation.json(), {
		error: { code: 'invalid_origin' }
	});
});

test('market connection rejects oversized JSON before contacting a provider', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify({ ...payload, ignored: ' '.repeat(8_192) })),
		owner,
		unavailableFetch
	);
	assert.equal(response.status, 400);
	assert.partialDeepStrictEqual(await response.json(), { error: { code: 'invalid_request' } });
});

test('the hosted market connection uses a saved key and returns only the requested summary', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify(payload)),
		{
			...owner,
			passkeySession: { ...owner.passkeySession, issuedAt: Date.now() - 301_000 }
		},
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
		owner,
		async (input) => {
			throw new Error(String(input));
		}
	);
	assert.equal(response.status, 502);
	const body = await response.text();
	assert.equal(JSON.parse(body).error.code, 'provider_transport_error');
	assert.doesNotMatch(body, /synthetic-market-connection-test-key|https:\/\//);
});

test('connection checks reject a request-supplied API key', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify({ ...payload, apiKey })),
		owner,
		unavailableFetch
	);
	assert.equal(response.status, 400);
	assert.partialDeepStrictEqual(await response.json(), { error: { code: 'invalid_request' } });
});

test('the owner must confirm their passkey again before changing a saved API key', async () => {
	const staleOwner = {
		...owner,
		passkeySession: { ...owner.passkeySession, issuedAt: Date.now() - 301_000 }
	};
	for (const data of [
		{ action: 'save', provider: 'jquants', apiKey },
		{ action: 'remove', provider: 'jquants' }
	]) {
		const response = await postMarketConnection(
			request(JSON.stringify(data)),
			staleOwner,
			unavailableFetch
		);
		assert.equal(response.status, 401);
		assert.partialDeepStrictEqual(await response.json(), {
			error: { code: 'fresh_passkey_required' }
		});
	}
});

test('connection checks require a configured vault', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify(payload)),
		{ ...owner, vault: null },
		unavailableFetch
	);
	assert.equal(response.status, 503);
});

test('market connection does not expose a storage error containing a key', async () => {
	const response = await postMarketConnection(
		request(JSON.stringify({ action: 'save', provider: 'jquants', apiKey })),
		{
			...owner,
			vault: {
				...owner.vault,
				save: async (_provider, key) => {
					throw new Error(key);
				}
			}
		},
		unavailableFetch
	);
	assert.equal(response.status, 503);
	const body = await response.text();
	assert.equal(JSON.parse(body).error.code, 'vault_unavailable');
	assert.ok(!body.includes(apiKey));
});

test('the hosted owner can save and remove a key without returning it in the response', async () => {
	let storedKey: string | null = null;
	const context: Parameters<typeof postMarketConnection>[1] = {
		...owner,
		vault: {
			read: async () => storedKey,
			save: async (provider, key, session) => {
				assert.equal(provider, 'jquants');
				assert.deepEqual(session, owner.passkeySession);
				storedKey = key;
			},
			remove: async (provider, session) => {
				assert.equal(provider, 'jquants');
				assert.deepEqual(session, owner.passkeySession);
				storedKey = null;
			}
		}
	};
	const saved = await postMarketConnection(
		request(JSON.stringify({ action: 'save', provider: 'jquants', apiKey })),
		context,
		unavailableFetch
	);
	assert.equal(saved.status, 200);
	assert.deepEqual(await saved.json(), { ok: true });
	assert.equal(storedKey, apiKey);
	const removed = await postMarketConnection(
		request(JSON.stringify({ action: 'remove', provider: 'jquants' })),
		context,
		unavailableFetch
	);
	assert.equal(removed.status, 200);
	assert.deepEqual(await removed.json(), { ok: true });
	const checked = await postMarketConnection(
		request(JSON.stringify(payload)),
		context,
		unavailableFetch
	);
	assert.equal(checked.status, 409);
	assert.partialDeepStrictEqual(await checked.json(), {
		error: { code: 'provider_not_configured' }
	});
});
