import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { PrivateWatchlistAlertPayload } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import {
	buildWatchlistWebhook,
	isWatchlistWebhookSecret,
	isWatchlistWebhookTarget,
	WEBHOOK_RECEIVER_URL
} from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-wire.ts';
import { createWatchlistWebhookReceiver } from '../../apps/web/src/watchlist-webhook-receiver.ts';

const now = Date.parse('2026-10-30T08:05:00.000Z');
const issuer = 'https://trendivis.example';
const target = 'owner-private';
const secret = Buffer.alloc(32, 251).toString('base64url');
const signingKey = Buffer.from(secret, 'base64url');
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
const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
before(async () => {
	db = await runtime.getD1Database('DB');
	const migration = await readFile(
		new URL(
			'../../apps/web/webhook-receiver-migrations/001_watchlist_webhook_receipts.sql',
			import.meta.url
		),
		'utf8'
	);
	await db.batch(
		migration
			.split(';')
			.filter((part) => part.trim())
			.map((part) => db.prepare(part))
	);
});
after(async () => runtime.dispose());

const receiver = createWatchlistWebhookReceiver({ now: () => now });
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function signed(body: string, event: string, timestamp = String(now / 1000), key = signingKey) {
	const keyId = digest(key);
	const signature = createHmac('sha256', key)
		.update(['trendivis.watchlist.webhook.v1', keyId, timestamp, event, ''].join('\n'))
		.update(body)
		.digest('hex');
	return new Headers({
		'content-type': 'application/json',
		'Trendivis-Webhook-Key-Id': keyId,
		'Trendivis-Webhook-Timestamp': timestamp,
		'Trendivis-Webhook-Event': event,
		'Trendivis-Webhook-Signature': 'v1=' + signature
	});
}

async function fixture(eventId: string) {
	const message = await buildWatchlistWebhook({ issuer, target, secret, eventId, payload, now });
	assert.ok(message);
	return message;
}

function receive(
	body: string,
	headers: Headers,
	options: { key?: string; url?: string; method?: string } = {}
) {
	return receiver.fetch(
		new Request(options.url ?? WEBHOOK_RECEIVER_URL, {
			method: options.method ?? 'POST',
			headers,
			body
		}),
		{
			DB: db,
			WATCHLIST_WEBHOOK_SECRET: options.key ?? secret,
			WATCHLIST_WEBHOOK_TARGET: target,
			WATCHLIST_WEBHOOK_ISSUER: issuer
		}
	);
}

test('builds exact, selection-only bytes with an independent HMAC and stable receipt', async () => {
	assert.ok(isWatchlistWebhookSecret(secret));
	assert.ok(!isWatchlistWebhookSecret(secret + '='));
	assert.ok(!isWatchlistWebhookSecret(secret.slice(0, -1) + '9'));
	assert.ok(isWatchlistWebhookTarget(target));
	assert.ok(!isWatchlistWebhookTarget('Owner-private'));
	assert.ok(!isWatchlistWebhookTarget('owner/target'));
	const eventId = 'persisted:sensitive-example';
	const { body, headers, receipt } = await fixture(eventId);
	const event = digest(JSON.stringify([issuer, target, eventId]));
	assert.equal(
		headers.get('Trendivis-Webhook-Signature'),
		signed(body, event).get('Trendivis-Webhook-Signature')
	);
	assert.equal(headers.get('Trendivis-Webhook-Key-Id'), digest(signingKey));
	assert.equal(headers.get('Trendivis-Webhook-Event'), event);
	assert.equal(receipt, digest(body));
	assert.ok(!body.includes(eventId));
	assert.ok(!body.includes(payload.instrumentId));
	assert.ok(!body.includes(secret));
	assert.equal(JSON.parse(body).signal.aiReview, 'not_performed');
	assert.equal(
		JSON.parse(body).signal.rankingUrl,
		issuer +
			'/market-data/watchlist/analysis?date=' +
			payload.session +
			'&rankingRun=' +
			payload.runKey
	);
});

test('validates method, signature, exact scope, selected fields and five-minute timestamp before writing', async () => {
	const { body, headers } = await fixture('verify');
	const event = headers.get('Trendivis-Webhook-Event')!;
	assert.equal((await receive(body.replace('"rank":1', '"rank":2'), headers)).status, 401);
	for (const offset of [-301, 301]) {
		assert.equal(
			(await receive(body, signed(body, event, String(now / 1000 + offset)))).status,
			401
		);
	}
	for (const invalid of [
		body.replace(target, 'other-target'),
		body.replace(issuer, 'https://wrong-origin.example'),
		body.replace('/market-data/watchlist/analysis', '/private'),
		body.replace('"rank":1', '"rank":1,"privateRawData":[]'),
		body + ' '.repeat(8192)
	])
		assert.equal((await receive(invalid, signed(invalid, event))).status, 401);
	assert.equal(
		(await receive(body, headers, { url: WEBHOOK_RECEIVER_URL + '?unused=1' })).status,
		404
	);
	assert.equal((await receive(body, headers, { method: 'PUT' })).status, 405);
	const before = await db
		.prepare(
			'SELECT count(*) AS count FROM watchlist_webhook_receipts WHERE issuer = ? AND event_id = ?'
		)
		.bind(issuer, event)
		.first();
	assert.equal(before?.count, 0);
	for (const offset of [-300, 300]) {
		assert.equal(
			(await receive(body, signed(body, event, String(now / 1000 + offset)))).status,
			200
		);
	}
});

test('records one immutable receipt across parallel retries, key rotation and conflicting signed bytes', async () => {
	const { body, headers, receipt } = await fixture('parallel');
	const event = headers.get('Trendivis-Webhook-Event')!;
	const results = await Promise.all(Array.from({ length: 8 }, () => receive(body, headers)));
	for (const response of results) {
		assert.equal(response.status, 200);
		assert.equal(await response.text(), JSON.stringify({ receipt }));
	}
	const collision = body.replace('"rank":1', '"rank":2');
	assert.notEqual(body, collision);
	assert.equal((await receive(collision, signed(collision, event))).status, 409);
	const rotated = Buffer.alloc(32, 123);
	assert.equal((await receive(body, headers, { key: rotated.toString('base64url') })).status, 401);
	const renewed = await receive(body, signed(body, event, String(now / 1000), rotated), {
		key: rotated.toString('base64url')
	});
	assert.equal(renewed.status, 200);
	assert.deepEqual(await renewed.json(), { receipt });
	const { results: rows } = await db
		.prepare(
			'SELECT receipt, body_json, accepted_at FROM watchlist_webhook_receipts WHERE issuer = ? AND event_id = ?'
		)
		.bind(issuer, event)
		.all();
	assert.deepEqual(rows, [{ receipt, body_json: body, accepted_at: new Date(now).toISOString() }]);
});

test('checks signature freshness at verification time if body reading crosses the window', async () => {
	const { body, headers } = await fixture('slow-body');
	let clock = now;
	const receiver = createWatchlistWebhookReceiver({ now: () => clock });
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				clock += 301_000;
				controller.enqueue(new TextEncoder().encode(body));
				controller.close();
			}
		},
		{ highWaterMark: 0 }
	);
	const response = await receiver.fetch(
		new Request(WEBHOOK_RECEIVER_URL, {
			method: 'POST',
			headers,
			body: stream,
			duplex: 'half'
		} as RequestInit),
		{
			DB: db,
			WATCHLIST_WEBHOOK_SECRET: secret,
			WATCHLIST_WEBHOOK_TARGET: target,
			WATCHLIST_WEBHOOK_ISSUER: issuer
		}
	);
	assert.equal(response.status, 401);
});

test('rejects independently signed noncanonical bytes without writing an event receipt', async () => {
	const { body, headers } = await fixture('canonical-wire');
	const event = headers.get('Trendivis-Webhook-Event')!;
	for (const invalid of [
		body.replace('"rank":1', '"rank":2,"rank":1'),
		body.replace('"version":1', '"version":1,"version":1'),
		JSON.stringify(JSON.parse(body), null, 2)
	]) {
		assert.notEqual(invalid, body);
		assert.equal((await receive(invalid, signed(invalid, event))).status, 401);
	}
	assert.equal(
		await db
			.prepare('SELECT event_id FROM watchlist_webhook_receipts WHERE issuer = ? AND event_id = ?')
			.bind(issuer, event)
			.first(),
		null
	);
});

test('requires publication before the next signed second and keeps fractional publication time', async () => {
	const eventId = 'publication-time';
	const firstPublishedAt = '2026-10-30T08:05:00.999999Z';
	const future = '2026-10-30T08:05:01.000000Z';
	const valid = await buildWatchlistWebhook({
		issuer,
		target,
		secret,
		eventId,
		now,
		payload: { ...payload, firstPublishedAt }
	});
	assert.ok(valid);
	assert.ok(valid.body.includes(firstPublishedAt));
	const event = valid.headers.get('Trendivis-Webhook-Event')!;
	const invalid = valid.body.replace(firstPublishedAt, future);
	assert.notEqual(invalid, valid.body);
	assert.equal((await receive(invalid, signed(invalid, event))).status, 401);
	assert.equal(
		await db
			.prepare('SELECT event_id FROM watchlist_webhook_receipts WHERE issuer = ? AND event_id = ?')
			.bind(issuer, event)
			.first(),
		null
	);
	assert.equal(
		await buildWatchlistWebhook({
			issuer,
			target,
			secret,
			eventId,
			now,
			payload: { ...payload, firstPublishedAt: future }
		}),
		null
	);
	assert.equal((await receive(valid.body, signed(valid.body, event))).status, 200);
});

test('stores canonical signed digest bytes once and binds the event hash to the digest date', async () => {
	const slotDay = '2026-10-30';
	const options = {
		issuer,
		target,
		secret,
		eventId: 'digest:' + slotDay,
		now,
		payload: {
			kind: 'daily_digest' as const,
			slotDay,
			count: 2,
			highlights: [
				{ ...payload, session: '2026-10-29' },
				{ ...payload, symbol: '44520', rank: 2 }
			]
		}
	};
	const wire = await buildWatchlistWebhook(options);
	assert.ok(wire);
	const event = wire.headers.get('Trendivis-Webhook-Event')!;
	const misdated = wire.body.replace(slotDay, '2026-11-01');
	assert.equal((await receive(misdated, signed(misdated, event))).status, 401);
	const wrongCount = wire.body.replace('"count":2', '"count":3');
	assert.equal((await receive(wrongCount, signed(wrongCount, event))).status, 401);
	const changedHighlight = wire.body.replace('"rank":2', '"rank":3');
	assert.notEqual(changedHighlight, wire.body);
	for (const duplicate of await Promise.all([
		receive(wire.body, wire.headers),
		receive(wire.body, wire.headers)
	])) {
		assert.equal(duplicate.status, 200);
		assert.deepEqual(await duplicate.json(), { receipt: wire.receipt });
	}
	assert.equal((await receive(changedHighlight, signed(changedHighlight, event))).status, 409);
	const { results } = await db
		.prepare(
			'SELECT receipt,body_json FROM watchlist_webhook_receipts WHERE issuer = ? AND event_id = ?'
		)
		.bind(issuer, event)
		.all();
	assert.deepEqual(results, [{ receipt: wire.receipt, body_json: wire.body }]);
});
