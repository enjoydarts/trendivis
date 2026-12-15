import assert from 'node:assert/strict';
import test from 'node:test';
import { marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://provider.invalid';

test('provider requests reject redirect and opaque responses without reading them or making a second call', async () => {
	const responses = [301, 302, 303, 307, 308].map((status) => new Response(null, { status }));
	for (const variant of [
		{ status: 200, redirected: true },
		{ status: 403, redirected: true },
		{ status: 429, redirected: true },
		{ status: 0, type: 'opaque' },
		{ status: 0, type: 'opaqueredirect' }
	]) {
		const response = Response.json({ blocked: true });
		for (const [property, value] of Object.entries(variant)) {
			Object.defineProperty(response, property, { value });
		}
		responses.push(response);
	}
	const requests: Array<RequestRedirect | undefined> = [];
	let headerReads = 0;
	let cancellations = 0;
	for (const response of responses) {
		Object.defineProperties(response, {
			headers: {
				get() {
					headerReads++;
					return new Headers({ location: 'https://redirect.invalid/private' });
				}
			},
			body: {
				value: new ReadableStream(
					{
						cancel() {
							cancellations++;
						}
					},
					{ highWaterMark: 0 }
				)
			}
		});
		const request = marketDataRequest('eodhd', origin, 1, async (_url, options) => {
			requests.push(options?.redirect);
			return response;
		});
		const url = new URL('/prices?api_token=synthetic', origin);
		await assert.rejects(request(url), (error) => {
			assert.ok(error instanceof ProviderError);
			assert.equal(error.code, 'transport_error');
			assert.equal(error.message, 'Provider request could not be completed');
			assert.equal(error.status, undefined);
			return true;
		});
		await assert.rejects(request(url), { code: 'budget_exhausted' });
	}
	assert.equal(headerReads, 0);
	assert.equal(cancellations, responses.length);
	assert.deepEqual(
		requests,
		responses.map(() => 'manual')
	);
});

test('provider requests keep successful JSON, authentication and rate-limit semantics', async () => {
	const statuses = [200, 403, 429, 304];
	const modes: Array<RequestRedirect | undefined> = [];
	const request = marketDataRequest('jquants', origin, statuses.length, async (_url, options) => {
		modes.push(options?.redirect);
		assert.equal(new Headers(options?.headers).get('x-api-key'), 'synthetic');
		const status = statuses.shift();
		return status === 304
			? new Response(null, { status })
			: Response.json({ test: true }, { status });
	});
	const call = () => request(new URL('/prices', origin), { 'x-api-key': 'synthetic' });
	assert.deepEqual(await call(), { test: true });
	await assert.rejects(call(), { code: 'authentication', status: 403 });
	await assert.rejects(call(), { code: 'rate_limited', status: 429 });
	await assert.rejects(call(), { code: 'http_error', status: 304 });
	assert.deepEqual(modes, ['manual', 'manual', 'manual', 'manual']);
});

test('provider requests can return bounded text while applying a per-request timeout', async () => {
	let optionsSeen: RequestInit | undefined;
	const request = marketDataRequest('eodhd', origin, 1, async (_url, options) => {
		optionsSeen = options;
		return new Response('Code,Ex,Date,Close\nAAPL,US,2026-12-11,100');
	});
	const result = await request(new URL('/bulk?fmt=csv', origin), undefined, {
		responseType: 'text',
		timeoutMs: 45_000
	});
	assert.equal(result, 'Code,Ex,Date,Close\nAAPL,US,2026-12-11,100');
	assert.ok(optionsSeen?.signal instanceof AbortSignal);
});
