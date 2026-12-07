import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrivateWatchlistAlertPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import { sendDiscordAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-transport.ts';

import { postLiveAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-live-transport.ts';

const webhookUrl = 'https://discord.com/api/v10/webhooks/123456789012345678/fixture_token';
const origin = 'https://trendivis.example';
const payload: PrivateWatchlistAlertPayload = {
	runKey: 'a'.repeat(64),
	session: '2026-10-30',
	instrumentId: 'jquants:72030',
	symbol: '72030',
	market: 'JP',
	strategyId: 'breakout_20',
	direction: 'bull',
	score: 92,
	rank: 1,
	grade: 'S',
	firstPublishedAt: '2026-10-30T08:00:00.000Z',
	asOf: '2026-10-30T07:00:00.000Z',
	coverage: { included: 10, requested: 12 },
	evidence: [{ group: 'trend', points: 25 }]
};
const send = (fetchImpl: typeof fetch) =>
	sendDiscordAlert({ webhookUrl, origin, payload, fetchImpl });

test('only sends selected context, disables Discord mentions, and pins the authenticated details URL', async () => {
	const result = await send(async (url, init) => {
		assert.equal(String(url), webhookUrl + '?wait=true');
		assert.equal(init?.method, 'POST');
		assert.equal(init?.redirect, 'manual');
		assert.ok(init?.signal);
		const message = JSON.parse(String(init?.body));
		assert.deepEqual(message.allowed_mentions, { parse: [] });
		const body = JSON.stringify(message);
		assert.match(body, /AI review not performed/i);
		assert.match(body, /rankingRun=a{64}/);
		assert.ok(body.includes(origin));
		assert.ok(!body.includes('fixture_token'));
		assert.ok(!body.includes('jquants:72030'));
		return Response.json({ id: '123456789012345679' });
	});
	assert.deepEqual(result, { kind: 'delivered', messageId: '123456789012345679' });
});

test('disallows noncanonical Discord destinations and unconfigured HTTPS origins before fetch', async () => {
	const fetchImpl: typeof fetch = async () => assert.fail('Invalid destination reached transport');
	for (const value of [
		webhookUrl + '?wait=true',
		webhookUrl + '#secret',
		webhookUrl + '\n',
		webhookUrl.replace('discord.com', 'discord.com.evil.test'),
		webhookUrl.replace('discord.com', 'discord.com:443'),
		webhookUrl.replace('discord.com', 'user@discord.com'),
		webhookUrl.replace('discord.com', '127.0.0.1'),
		webhookUrl.replace('https:', 'http:'),
		webhookUrl.replace('/v10', '/v9'),
		webhookUrl.replace('fixture_token', '%66ixture_token')
	])
		assert.deepEqual(await sendDiscordAlert({ webhookUrl: value, origin, payload, fetchImpl }), {
			kind: 'failed'
		});
	for (const candidate of [
		'http://localhost:5173',
		'https://localhost',
		origin + '/settings',
		origin + '/'
	])
		assert.deepEqual(
			await sendDiscordAlert({ webhookUrl, origin: candidate, payload, fetchImpl }),
			{ kind: 'failed' }
		);
});

test('distinguishes definite rejection, bounded rate limiting, and uncertain acceptance without reading error bodies', async () => {
	const mocked = (status: number) => async () => new Response(null, { status });
	assert.deepEqual(await send(mocked(401)), { kind: 'failed' });
	assert.deepEqual(await send(mocked(408)), { kind: 'uncertain' });
	assert.deepEqual(await send(mocked(500)), { kind: 'uncertain' });
	assert.deepEqual(await send(mocked(204)), { kind: 'uncertain' });
	assert.deepEqual(await send(async () => Response.json({ id: 1234 })), { kind: 'uncertain' });
	assert.deepEqual(await send(async () => Response.json({ id: '9'.repeat(21) })), {
		kind: 'uncertain'
	});
	assert.deepEqual(await send(async () => new Response('x'.repeat(70_000))), { kind: 'uncertain' });
	assert.deepEqual(
		await send(async () => {
			throw new Error('Synthetic network error');
		}),
		{ kind: 'uncertain' }
	);
	assert.deepEqual(
		await send(async () =>
			Response.json(
				{ retry_after: 3.2001 },
				{
					status: 429,
					headers: { 'retry-after': '2' }
				}
			)
		),
		{ kind: 'limited', retryAfterMs: 3201 }
	);
	assert.deepEqual(
		await send(
			async () =>
				new Response(null, {
					status: 429,
					headers: { 'retry-after': '90000' }
				})
		),
		{ kind: 'limited', retryAfterMs: 90_000_000 }
	);
});

test('redirects and opaque responses never reach receipt or rate limit classification', async () => {
	const responses = Array.from({ length: 100 }, (_, i) => new Response(null, { status: 300 + i }));
	for (const variant of [
		{ status: 200, redirected: true },
		{ status: 429, redirected: true },
		{ status: 0, type: 'opaque' },
		{ status: 0, type: 'opaqueredirect' }
	]) {
		const response = new Response(null);
		for (const [property, value] of Object.entries(variant)) {
			Object.defineProperty(response, property, { value });
		}
		responses.push(response);
	}
	const redirectModes: Array<RequestRedirect | undefined> = [];
	let headerReads = 0;
	let classifications = 0;
	for (const response of responses) {
		Object.defineProperty(response, 'headers', {
			get() {
				headerReads++;
				return new Headers({ location: 'https://redirect.invalid/private' });
			}
		});
		const result = await postLiveAlert(
			new URL('https://discord.com'),
			{},
			async (_url, options) => {
				redirectModes.push(options?.redirect);
				return response;
			},
			async () => {
				classifications++;
				return { kind: 'delivered', messageId: 'must-not-be-classified' };
			}
		);
		assert.deepEqual(result, { kind: 'uncertain' });
	}
	assert.equal(classifications, 0);
	assert.equal(headerReads, 0);
	assert.deepEqual(
		redirectModes,
		responses.map(() => 'manual')
	);
});

test('preserves a known Discord rate limit when the error body stalls', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let cancelled = false;
	let onRead: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		onRead = resolve;
	});
	const result = send(
		async () =>
			new Response(
				new ReadableStream(
					{
						pull() {
							onRead?.();
						},
						cancel() {
							cancelled = true;
						}
					},
					{ highWaterMark: 0 }
				),
				{ status: 429, headers: { 'retry-after': '172800.001' } }
			)
	);
	await started;
	t.mock.timers.tick(8000);
	assert.deepEqual(await result, { kind: 'limited', retryAfterMs: 172_800_001 });
	assert.equal(cancelled, true);
});
