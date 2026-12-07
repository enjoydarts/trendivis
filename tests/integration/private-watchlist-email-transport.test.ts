import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { PrivateWatchlistAlertPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import {
	isWatchlistEmailBinding,
	sendEmailAlert,
	type WatchlistEmailBinding
} from '../../apps/web/src/lib/server/v03/private-watchlist-email-transport.ts';

const from = 'signals+daily@Sender.invalid';
const to = 'owner@recipient.invalid';
const origin = 'https://trendivis.example';
const messageId = '<opaque-token.34@sender.invalid>';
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

const send = (binding: WatchlistEmailBinding) =>
	sendEmailAlert({ from, to, origin, payload, binding });

test('sends one structured plain-text recipient and only returns a hash of the acceptance ID', async () => {
	const binding: WatchlistEmailBinding = {
		async send(message) {
			assert.deepEqual(Object.keys(message).sort(), ['from', 'subject', 'text', 'to']);
			assert.equal(message.from, from);
			assert.equal(message.to, to);
			assert.ok('text' in message && message.text);
			assert.match(message.subject, /72030/);
			assert.match(message.text, /AI review not performed/);
			assert.match(
				message.text,
				/https:\/\/trendivis\.example\/market-data\/watchlist\/analysis\?date=2026-10-30&rankingRun=a{64}/
			);
			assert.ok(!message.text.includes(payload.instrumentId));
			assert.ok(!message.text.includes(to));
			return { messageId };
		}
	};
	assert.ok(isWatchlistEmailBinding(binding));
	assert.ok(!isWatchlistEmailBinding({ send: 'fake' }));
	assert.deepEqual(await send(binding), {
		kind: 'delivered',
		messageId: createHash('sha256').update(messageId).digest('hex')
	});
});

test('rejects list addresses, display names, injection, and noncanonical origins without calling the binding', async () => {
	const binding: WatchlistEmailBinding = {
		async send() {
			assert.fail('Unapproved request');
		}
	};
	for (const invalid of [
		to + ',second@recipient.invalid',
		'Owner <' + to + '>',
		to + '\n',
		' ' + to,
		'a..b@recipient.invalid',
		'owner@localhost',
		'owner@-recipient.invalid'
	]) {
		assert.deepEqual(await sendEmailAlert({ from, to: invalid, origin, payload, binding }), {
			kind: 'failed'
		});
	}
	for (const invalid of [
		'http://trendivis.example',
		'https://user@trendivis.example',
		origin + '/private',
		'https://127.0.0.1'
	]) {
		assert.deepEqual(await sendEmailAlert({ from, to, origin: invalid, payload, binding }), {
			kind: 'failed'
		});
	}
	assert.deepEqual(
		await sendEmailAlert({ from, to, origin, payload: { ...payload, score: 0 }, binding }),
		{ kind: 'failed' }
	);
});

test('treats only documented known Cloudflare rejections or pauses as conclusive', async () => {
	const failing = (code?: string) =>
		send({
			async send() {
				throw Object.assign(new Error('redacted provider detail'), { code });
			}
		});
	assert.deepEqual(await failing('E_RECIPIENT_PLAN_RESTRICTED'), { kind: 'failed' });
	assert.deepEqual(await failing('E_SENDER_NOT_VERIFIED'), { kind: 'failed' });
	assert.deepEqual(await failing('E_RATE_LIMIT_EXCEEDED'), {
		kind: 'limited',
		retryAfterMs: 60_000
	});
	assert.deepEqual(await failing('E_DAILY_LIMIT_EXCEEDED'), {
		kind: 'limited',
		retryAfterMs: 86_400_000
	});
	assert.deepEqual(await failing('E_EMAIL_SENDING_NOT_READY'), {
		kind: 'limited',
		retryAfterMs: 900_000
	});
	for (const code of ['E_DELIVERY_FAILED', 'E_INTERNAL_SERVER_ERROR', 'E_UNKNOWN', undefined]) {
		assert.deepEqual(await failing(code), { kind: 'uncertain' });
	}
});

test('treats malformed acknowledgements and a post-send timeout as uncertain', async (t) => {
	for (const id of [
		'bare-id',
		'<id@domain>\n',
		'<\r\na@domain>',
		'<a@@domain>',
		'<a..b@domain>',
		'<a:b@domain>',
		'<id@' + 'a'.repeat(513) + '>',
		''
	]) {
		assert.deepEqual(
			await send({
				async send() {
					return { messageId: id };
				}
			}),
			{ kind: 'uncertain' }
		);
	}
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let complete: (receipt: { messageId: string }) => void = () => undefined;
	const pending = send({
		async send() {
			return new Promise((resolve) => {
				complete = resolve;
			});
		}
	});
	t.mock.timers.tick(8_000);
	assert.deepEqual(await pending, { kind: 'uncertain' });
	complete({ messageId });
});
