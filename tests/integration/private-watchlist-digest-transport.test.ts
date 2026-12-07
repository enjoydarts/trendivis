import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { PrivateWatchlistAlertPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import type { PrivateWatchlistDigestPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-digest-envelope.ts';
import { sendDiscordAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-transport.ts';
import { sendEmailAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-email-transport.ts';
import { sendTelegramAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-telegram-transport.ts';
import { sendWebhookAlert } from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-transport.ts';
import {
	buildWatchlistWebhook,
	verifyWatchlistWebhook,
	WEBHOOK_RECEIVER_URL
} from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-wire.ts';

const issuer = 'https://trendivis.example';
const slotDay = '2026-10-30';
const now = Date.parse('2026-10-30T11:00:00.000Z');
const secret = Buffer.alloc(32, 130).toString('base64url');
const target = 'local-receiver';
const signal: PrivateWatchlistAlertPayload = {
	runKey: 'a'.repeat(64),
	session: slotDay,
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
const payload: PrivateWatchlistDigestPayload = {
	kind: 'daily_digest',
	slotDay,
	count: 8,
	highlights: Array.from({ length: 5 }, (_, index) => ({
		...signal,
		symbol: String(72030 + index),
		instrumentId: 'jquants:' + (72030 + index),
		rank: index + 1,
		runKey: String(index).repeat(64)
	}))
};

function inspectSummary(summary: string) {
	assert.match(summary, /daily digest/i);
	assert.match(summary, /2026-10-30/);
	assert.match(summary, /8/);
	assert.match(summary, /AI review not performed/);
	for (const highlight of payload.highlights) {
		assert.ok(summary.includes(highlight.symbol));
		assert.ok(summary.includes('rankingRun=' + highlight.runKey));
	}
	assert.doesNotMatch(summary, /jquants:|fixture_token|api_key|provider_raw/);
	assert.ok(Buffer.byteLength(summary) < 4096);
}

test('Discord, Telegram, and Email each send one bounded summary for all highlights', async () => {
	const notifications: string[] = [];
	const discord = await sendDiscordAlert({
		webhookUrl: 'https://discord.com/api/v10/webhooks/123456789012345678/fixture_token',
		payload,
		origin: issuer,
		async fetchImpl(_url, options) {
			const body = JSON.parse(String(options?.body));
			assert.deepEqual(body.allowed_mentions, { parse: [] });
			assert.equal(body.embeds.length, 1);
			notifications.push(JSON.stringify(body.embeds[0]));
			return Response.json({ id: '123456789012345679' });
		}
	});
	assert.equal(discord.kind, 'delivered');
	const telegram = await sendTelegramAlert({
		botToken: '123456789:fixture_token',
		chatId: '-1001234567890',
		origin: issuer,
		payload,
		async fetchImpl(_url, options) {
			const body = JSON.parse(String(options?.body));
			assert.equal(body.chat_id, -1001234567890);
			assert.deepEqual(body.link_preview_options, { is_disabled: true });
			notifications.push(body.text);
			return Response.json({ ok: true, result: { message_id: 13, chat: { id: -1001234567890 } } });
		}
	});
	assert.equal(telegram.kind, 'delivered');
	const email = await sendEmailAlert({
		from: 'alerts@sender.invalid',
		to: 'owner@recipient.invalid',
		origin: issuer,
		payload,
		binding: {
			async send(message) {
				assert.deepEqual(Object.keys(message).sort(), ['from', 'subject', 'text', 'to']);
				assert.ok('text' in message && message.text);
				notifications.push(message.text);
				return { messageId: '<digest@sender.invalid>' };
			}
		}
	});
	assert.equal(email.kind, 'delivered');
	assert.equal(notifications.length, 3);
	for (const message of notifications) inspectSummary(message);
});

test('invalid digest counts, dates, or one invalid highlight prevent sending any of the batch', async () => {
	let calls = 0;
	for (const invalid of [
		{ ...payload, count: 101 },
		{ ...payload, count: 0 },
		{ ...payload, count: 3 },
		{ ...payload, slotDay: '2026-02-30' },
		{
			...payload,
			highlights: [...payload.highlights.slice(0, 4), { ...signal, runKey: 'not-pinned' }]
		}
	]) {
		const result = await sendEmailAlert({
			from: 'alerts@sender.invalid',
			to: 'owner@recipient.invalid',
			origin: issuer,
			payload: invalid,
			binding: {
				async send() {
					calls++;
					return { messageId: '<digest@sender.invalid>' };
				}
			}
		});
		assert.deepEqual(result, { kind: 'failed' });
	}
	assert.equal(calls, 0);
});

test('sends one signed v2 digest over the fixed service binding and validates the receiver receipt', async () => {
	const eventId = 'digest:' + slotDay;
	let calls = 0;
	const expected = createHash('sha256')
		.update(JSON.stringify([issuer, target, eventId]))
		.digest('hex');
	const result = await sendWebhookAlert({
		issuer,
		target,
		secret,
		eventId,
		payload,
		now,
		binding: {
			async fetch(request) {
				calls++;
				assert.equal(request.url, WEBHOOK_RECEIVER_URL);
				assert.equal(request.method, 'POST');
				const verified = await verifyWatchlistWebhook(request, {
					issuer,
					target,
					secret,
					now: () => now
				});
				assert.ok(verified);
				assert.equal(verified.eventId, expected);
				const signedBody = JSON.parse(verified.body);
				assert.equal(signedBody.version, 2);
				assert.equal(signedBody.digest.kind, 'daily_digest');
				assert.equal(signedBody.digest.slotDay, slotDay);
				assert.equal(signedBody.digest.count, 8);
				assert.equal(signedBody.digest.highlights.length, 5);
				for (const [index, highlight] of signedBody.digest.highlights.entries()) {
					assert.equal(highlight.symbol, payload.highlights[index].symbol);
					assert.match(
						highlight.rankingUrl,
						new RegExp('rankingRun=' + payload.highlights[index].runKey)
					);
					assert.equal(highlight.instrumentId, undefined);
				}
				return Response.json({ receipt: verified.receipt });
			}
		}
	});
	assert.equal(result.kind, 'delivered');
	assert.equal(calls, 1);
	assert.equal(
		await buildWatchlistWebhook({
			issuer,
			target,
			secret,
			eventId: 'digest:2026-10-31',
			payload,
			now
		}),
		null
	);
	assert.equal(
		await buildWatchlistWebhook({
			issuer,
			target,
			secret,
			eventId,
			now,
			payload: {
				...payload,
				highlights: [
					...payload.highlights.slice(1),
					{ ...signal, firstPublishedAt: '2026-10-30T11:00:01.000Z' }
				]
			}
		}),
		null
	);
});
