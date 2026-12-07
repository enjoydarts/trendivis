import { sha256 } from './artifacts.ts';
import { utcInstant } from './private-research-report.ts';
import type { PrivateWatchlistAlertPayload } from './private-watchlist-alert-store.ts';
import { isLiveAlertOrigin, liveAlertContext } from './private-watchlist-live-transport.ts';

export const WEBHOOK_RECEIVER_URL = 'https://webhook-receiver.invalid/internal/signal';
const maxBodyBytes = 8 * 1024;
const maxClockSkew = 300;
const token = /^[0-9a-f]{64}$/;
const targetSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const keyEncoding = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const evidenceGroups = new Set(['trend', 'momentum', 'volume', 'structure', 'relative']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const keyIdHeader = 'Trendivis-Webhook-Key-Id';
const timestampHeader = 'Trendivis-Webhook-Timestamp';
const eventHeader = 'Trendivis-Webhook-Event';
const signatureHeader = 'Trendivis-Webhook-Signature';

export function isWatchlistWebhookTarget(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 64 && targetSlug.exec(value)?.[0] === value;
}

export function isWatchlistWebhookSecret(value: unknown): value is string {
	return typeof value === 'string' && value.length === 43 && keyEncoding.test(value);
}

function keyBytes(secret: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(secret.replaceAll('-', '+').replaceAll('_', '/') + '='), (byte) =>
		byte.charCodeAt(0)
	);
}

function instantSeconds(now: number): string | null {
	const seconds = Math.floor(now / 1000);
	return Number.isSafeInteger(seconds) && seconds > 0 ? String(seconds) : null;
}

function withinClockSkew(timestamp: string, now: number): boolean {
	const currentSecond = instantSeconds(now);
	return (
		currentSecond !== null && Math.abs(Number(timestamp) - Number(currentSecond)) <= maxClockSkew
	);
}

function publishedWithinSignedTime(firstPublishedAt: string | null, timestamp: string): boolean {
	return firstPublishedAt !== null && Date.parse(firstPublishedAt) < (Number(timestamp) + 1) * 1000;
}

function signatureInput(
	keyId: string,
	timestamp: string,
	event: string,
	raw: Uint8Array
): Uint8Array<ArrayBuffer> {
	const prefix = encoder.encode(
		['trendivis.watchlist.webhook.v1', keyId, timestamp, event, ''].join('\n')
	);
	const message = new Uint8Array(prefix.length + raw.length);
	message.set(prefix);
	message.set(raw, prefix.length);
	return message;
}

function selectedSignal(payload: PrivateWatchlistAlertPayload, issuer: string) {
	const context = liveAlertContext(payload, issuer);
	const rankingUrl = context?.fields.find(({ name }) => name === 'Details')?.value;
	if (!rankingUrl) return null;
	return {
		market: payload.market,
		symbol: payload.symbol,
		session: payload.session,
		asOf: utcInstant(payload.asOf),
		firstPublishedAt: utcInstant(payload.firstPublishedAt),
		strategyId: payload.strategyId,
		direction: payload.direction,
		grade: payload.grade,
		score: payload.score,
		rank: payload.rank,
		coverage: { included: payload.coverage.included, requested: payload.coverage.requested },
		evidence: payload.evidence
			.filter(
				({ group, points }) =>
					evidenceGroups.has(group) && Number.isFinite(points) && points >= 0 && points <= 100
			)
			.slice(0, 3)
			.map(({ group, points }) => ({ group, points })),
		rankingUrl,
		aiReview: 'not_performed'
	};
}

export async function buildWatchlistWebhook({
	issuer,
	target,
	secret,
	eventId,
	payload,
	now
}: {
	issuer: string;
	target: string;
	secret: string;
	eventId: string;
	payload: PrivateWatchlistAlertPayload;
	now: number;
}): Promise<{ body: string; headers: Headers; receipt: string } | null> {
	const timestamp = instantSeconds(now);
	if (
		!timestamp ||
		!isLiveAlertOrigin(issuer) ||
		!isWatchlistWebhookTarget(target) ||
		!isWatchlistWebhookSecret(secret) ||
		typeof eventId !== 'string' ||
		eventId.length === 0 ||
		eventId.length > 1024
	)
		return null;
	let signal: ReturnType<typeof selectedSignal>;
	try {
		signal = selectedSignal(payload, issuer);
	} catch {
		return null;
	}
	if (!signal || !publishedWithinSignedTime(signal.firstPublishedAt, timestamp)) return null;
	const event = await sha256(encoder.encode(JSON.stringify([issuer, target, eventId])));
	const body = JSON.stringify({ version: 1, issuer, target, eventId: event, signal });
	const raw = encoder.encode(body);
	if (raw.length > maxBodyBytes) return null;
	const key = keyBytes(secret);
	const [keyId, receipt, signingKey] = await Promise.all([
		sha256(key),
		sha256(raw),
		crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	]);
	const signed = await crypto.subtle.sign(
		'HMAC',
		signingKey,
		signatureInput(keyId, timestamp, event, raw)
	);
	const signature = Array.from(new Uint8Array(signed), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
	return {
		body,
		receipt,
		headers: new Headers({
			'content-type': 'application/json',
			[keyIdHeader]: keyId,
			[timestampHeader]: timestamp,
			[eventHeader]: event,
			[signatureHeader]: 'v1=' + signature
		})
	};
}

function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function validatedBody(
	body: string,
	issuer: string,
	target: string,
	eventId: string,
	timestamp: string
): boolean {
	const parsed = object(JSON.parse(body));
	const signal = object(parsed?.signal);
	if (typeof signal?.rankingUrl !== 'string') return false;
	const link = new URL(signal.rankingUrl);
	if (link.origin !== issuer) return false;
	const reconstructed = selectedSignal(
		{ ...signal, runKey: link.searchParams.get('rankingRun') } as PrivateWatchlistAlertPayload,
		issuer
	);
	return (
		reconstructed !== null &&
		publishedWithinSignedTime(reconstructed.firstPublishedAt, timestamp) &&
		body === JSON.stringify({ version: 1, issuer, target, eventId, signal: reconstructed })
	);
}

async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const raw = new Uint8Array(maxBodyBytes);
	let offset = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return offset > 0 ? raw.subarray(0, offset) : null;
			if (offset + chunk.value.byteLength > raw.byteLength) {
				void reader.cancel().catch(() => undefined);
				return null;
			}
			raw.set(chunk.value, offset);
			offset += chunk.value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
}

export async function verifyWatchlistWebhook(
	request: Request,
	{
		issuer,
		target,
		secret,
		now
	}: { issuer: string; target: string; secret: string; now: () => number }
): Promise<{ eventId: string; body: string; receipt: string } | null> {
	const keyId = request.headers.get(keyIdHeader);
	const timestamp = request.headers.get(timestampHeader);
	const eventId = request.headers.get(eventHeader);
	const signed = request.headers.get(signatureHeader);
	if (
		!isLiveAlertOrigin(issuer) ||
		!isWatchlistWebhookTarget(target) ||
		!isWatchlistWebhookSecret(secret) ||
		request.headers.get('content-type') !== 'application/json' ||
		!keyId ||
		!token.test(keyId) ||
		!eventId ||
		!token.test(eventId) ||
		!signed ||
		signed.length !== 67 ||
		!signed.startsWith('v1=') ||
		!token.test(signed.slice(3)) ||
		!timestamp ||
		/^[1-9][0-9]{0,12}$/.exec(timestamp)?.[0] !== timestamp ||
		!withinClockSkew(timestamp, now())
	)
		return null;
	const key = keyBytes(secret);
	if ((await sha256(key)) !== keyId) return null;
	const raw = await readBody(request);
	if (!raw) return null;
	const signature = Uint8Array.from(signed.slice(3).match(/../g) ?? [], (byte) =>
		Number.parseInt(byte, 16)
	);
	const verifyKey = await crypto.subtle.importKey(
		'raw',
		key,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify']
	);
	if (
		!(await crypto.subtle.verify(
			'HMAC',
			verifyKey,
			signature,
			signatureInput(keyId, timestamp, eventId, raw)
		))
	)
		return null;
	if (!withinClockSkew(timestamp, now())) return null;
	try {
		const body = decoder.decode(raw);
		return validatedBody(body, issuer, target, eventId, timestamp)
			? { eventId, body, receipt: await sha256(raw) }
			: null;
	} catch {
		return null;
	}
}
