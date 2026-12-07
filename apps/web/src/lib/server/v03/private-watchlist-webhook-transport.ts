import type { PrivateWatchlistNotification } from './private-watchlist-digest-envelope.ts';
import {
	boundedLiveAlertJson,
	liveAlertRateLimit,
	liveAlertRejection,
	type LiveAlertDeliveryResult
} from './private-watchlist-live-transport.ts';
import { buildWatchlistWebhook, WEBHOOK_RECEIVER_URL } from './private-watchlist-webhook-wire.ts';

export type WatchlistWebhookBinding = { fetch(request: Request): Promise<Response> };

const timeoutMs = 8_000;
const httpDate = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function isWatchlistWebhookBinding(value: unknown): value is WatchlistWebhookBinding {
	return (
		value !== null &&
		typeof value === 'object' &&
		'fetch' in value &&
		typeof value.fetch === 'function'
	);
}

export async function sendWebhookAlert({
	issuer,
	target,
	secret,
	eventId,
	payload,
	now,
	binding
}: {
	issuer: string;
	target: string;
	secret: string;
	eventId: string;
	payload: PrivateWatchlistNotification;
	now: number;
	binding: WatchlistWebhookBinding;
}): Promise<LiveAlertDeliveryResult> {
	if (!isWatchlistWebhookBinding(binding)) return { kind: 'failed' };
	const signed = await buildWatchlistWebhook({
		issuer,
		target,
		secret,
		eventId,
		payload,
		now
	}).catch(() => null);
	if (!signed) return { kind: 'failed' };
	const { headers, body, receipt } = signed;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<LiveAlertDeliveryResult>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve({ kind: 'uncertain' });
		}, timeoutMs);
	});
	async function send(): Promise<LiveAlertDeliveryResult> {
		try {
			const response = await binding.fetch(
				new Request(WEBHOOK_RECEIVER_URL, {
					method: 'POST',
					headers,
					body,
					redirect: 'manual',
					credentials: 'omit',
					signal: controller.signal
				})
			);
			try {
				if (response.redirected || (response.status >= 300 && response.status < 400)) {
					return { kind: 'uncertain' };
				}
				if (response.status === 429) {
					const retryAfter = response.headers.get('retry-after');
					const retryAt = retryAfter && httpDate.test(retryAfter) ? Date.parse(retryAfter) : NaN;
					return liveAlertRateLimit(
						response,
						Number.isFinite(retryAt) ? (retryAt - now) / 1000 : undefined
					);
				}
				if (!response.ok) return liveAlertRejection(response.status);
				if (
					response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
					'application/json'
				) {
					return { kind: 'uncertain' };
				}
				const result = await boundedLiveAlertJson(response, controller.signal);
				return result && Object.keys(result).length === 1 && result.receipt === receipt
					? { kind: 'delivered', messageId: receipt }
					: { kind: 'uncertain' };
			} finally {
				if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
			}
		} catch {
			return { kind: 'uncertain' };
		}
	}
	try {
		return await Promise.race([send(), deadline]);
	} finally {
		clearTimeout(timer);
	}
}
