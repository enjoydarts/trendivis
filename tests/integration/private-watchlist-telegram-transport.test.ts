import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrivateWatchlistAlertPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import { sendTelegramAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-telegram-transport.ts';

const botToken = '123456789:telegram_test_token';
const chatId = '-1001234567890';
const origin = 'https://trendivis.example';
const payload: PrivateWatchlistAlertPayload = {
	runKey: 'a'.repeat(64),
	session: '2026-10-30',
	instrumentId: 'jquants:72030',
	symbol: '72030',
	market: 'JP',
	strategyId: 'breakout_20',
	direction: 'bear',
	score: 92,
	rank: 1,
	grade: 'S',
	firstPublishedAt: '2026-10-30T08:00:00.000Z',
	asOf: '2026-10-30T07:00:00.000Z',
	coverage: { included: 10, requested: 12 },
	evidence: [{ group: 'trend', points: 25 }]
};

const send = (fetchImpl: typeof fetch) =>
	sendTelegramAlert({ botToken, chatId, origin, payload, fetchImpl });

test('posts approved plain-text alerts to the exact Telegram chat and validates a short message ID', async () => {
	const result = await send(async (url, options) => {
		assert.equal(String(url), `https://api.telegram.org/bot${botToken}/sendMessage`);
		assert.equal(options?.method, 'POST');
		assert.equal(options?.credentials, 'omit');
		assert.equal(options?.redirect, 'manual');
		assert.ok(options?.signal);
		const body = JSON.parse(String(options?.body));
		assert.equal(body.chat_id, Number(chatId));
		assert.equal(body.protect_content, true);
		assert.equal(body.allow_paid_broadcast, false);
		assert.equal(body.parse_mode, undefined);
		assert.deepEqual(body.link_preview_options, { is_disabled: true });
		assert.match(body.text, /AI review not performed/);
		assert.match(body.text, /rankingRun=a{64}/);
		assert.ok(!body.text.includes(botToken));
		assert.ok(!body.text.includes(chatId));
		assert.ok(!body.text.includes(payload.instrumentId));
		return Response.json({ ok: true, result: { message_id: 8, chat: { id: Number(chatId) } } });
	});
	assert.deepEqual(result, { kind: 'delivered', messageId: '8' });
});

test('rejects alternate recipients, token injection and noncanonical origin before transport', async () => {
	const fetchImpl: typeof fetch = async () =>
		assert.fail('Invalid Telegram operation reached transport');
	for (const [token, chat, app] of [
		[botToken, '@mutable_alias', origin],
		[botToken, '0', origin],
		[botToken, '+4', origin],
		[botToken, '01', origin],
		[botToken, '4503599627370496', origin],
		[botToken, chatId + '\n', origin],
		[botToken + '/getUpdates', chatId, origin],
		[botToken + '?secret', chatId, origin],
		[botToken, chatId, 'http://localhost:5173']
	])
		assert.deepEqual(
			await sendTelegramAlert({ botToken: token, chatId: chat, origin: app, payload, fetchImpl }),
			{ kind: 'failed' }
		);
});

test('distinguishes Telegram backoff, explicit rejection, and unknown acknowledgement', async () => {
	const envelope =
		(body: Record<string, unknown>, status = 200, headers: HeadersInit = {}) =>
		async () =>
			Response.json(body, { status, headers });
	assert.deepEqual(
		await send(envelope({ ok: false, parameters: { migrate_to_chat_id: -4 } }, 400)),
		{ kind: 'failed' }
	);
	assert.deepEqual(await send(envelope({ ok: false, error_code: 401 })), { kind: 'failed' });
	assert.deepEqual(
		await send(envelope({ ok: false, error_code: 429, parameters: { retry_after: 3 } })),
		{ kind: 'limited', retryAfterMs: 3000 }
	);
	assert.deepEqual(
		await send(
			envelope({ ok: false, parameters: { retry_after: 15 } }, 429, { 'retry-after': '16' })
		),
		{ kind: 'limited', retryAfterMs: 16000 }
	);
	assert.deepEqual(await send(envelope({ parameters: { retry_after: 86000000 } }, 429)), {
		kind: 'limited',
		retryAfterMs: 86_000_000_000
	});
	for (const body of [
		{ ok: true, result: { message_id: 8, chat: { id: 1 } } },
		{ ok: true, result: { message_id: 0, chat: { id: Number(chatId) } } },
		{ result: { message_id: 8, chat: { id: Number(chatId) } } },
		{ ok: true, result: { message_id: '8', chat: { id: Number(chatId) } } }
	])
		assert.deepEqual(await send(envelope(body)), { kind: 'uncertain' });
	assert.deepEqual(await send(async () => new Response(null, { status: 408 })), {
		kind: 'uncertain'
	});
	assert.deepEqual(await send(envelope({ ok: false, error_code: 429 }, 503)), {
		kind: 'uncertain'
	});
	assert.deepEqual(await send(async () => new Response('x'.repeat(70_000))), { kind: 'uncertain' });
	assert.deepEqual(
		await send(async () => {
			throw new Error('Synthetic secret never propagates');
		}),
		{ kind: 'uncertain' }
	);
});

test('an indefinitely open acknowledgement body is cancelled at the transport deadline', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let cancelled = false;
	let finishRead: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		finishRead = resolve;
	});
	const result = send(
		async () =>
			new Response(
				new ReadableStream({
					pull() {
						finishRead?.();
					},
					cancel() {
						cancelled = true;
					}
				})
			)
	);
	await started;
	t.mock.timers.tick(8000);
	assert.deepEqual(await result, { kind: 'uncertain' });
	assert.equal(cancelled, true);
});

test('bounds overflowing Telegram rate hints without losing the retry disposition', async () => {
	assert.deepEqual(
		await send(async () => new Response('{"parameters":{"retry_after":1e309}}', { status: 429 })),
		{ kind: 'limited', retryAfterMs: 2_147_483_647_000 }
	);
	assert.deepEqual(
		await send(async () =>
			Response.json(
				{ parameters: { retry_after: -1 } },
				{
					status: 429,
					headers: { 'retry-after': 'NaN' }
				}
			)
		),
		{ kind: 'limited', retryAfterMs: 60_000 }
	);
});

test('preserves a known Telegram rate limit when the error body stalls', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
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
						}
					},
					{ highWaterMark: 0 }
				),
				{ status: 429, headers: { 'retry-after': '90000' } }
			)
	);
	await started;
	t.mock.timers.tick(8000);
	assert.deepEqual(await result, { kind: 'limited', retryAfterMs: 90_000_000 });
});
