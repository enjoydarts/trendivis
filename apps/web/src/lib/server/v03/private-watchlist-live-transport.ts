import { V03_STRATEGIES } from '@trendivis/core';
import { isProviderSession } from '@trendivis/providers';
import type { PrivateWatchlistAlertPayload } from './private-watchlist-alert-store.ts';
import { utcInstant } from './private-research-report.ts';

export type LiveAlertDeliveryResult =
	| { kind: 'delivered'; messageId: string }
	| { kind: 'limited'; retryAfterMs: number }
	| { kind: 'failed' }
	| { kind: 'uncertain' };

const publicHostname = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;
const strategies = new Set<string>(V03_STRATEGIES);
const evidenceGroups = new Set(['trend', 'momentum', 'volume', 'structure', 'relative']);
const timeoutMs = 8_000;
const maxBodyBytes = 64 * 1024;
// Keep the persisted SQLite retry timestamp representable even for overflowing provider hints.
const maxRetrySeconds = 2_147_483_647;

export function isLiveAlertOrigin(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	try {
		const url = new URL(value);
		return (
			url.protocol === 'https:' &&
			url.origin === value &&
			publicHostname.test(url.hostname) &&
			!url.hostname.endsWith('.localhost')
		);
	} catch {
		return false;
	}
}

export function liveAlertContext(payload: PrivateWatchlistAlertPayload, origin: string) {
	const asOf = typeof payload.asOf === 'string' ? utcInstant(payload.asOf) : null;
	const published =
		typeof payload.firstPublishedAt === 'string' ? utcInstant(payload.firstPublishedAt) : null;
	if (
		payload.market !== 'JP' ||
		typeof payload.symbol !== 'string' ||
		/^[A-Z0-9]{4,5}$/.exec(payload.symbol)?.[0] !== payload.symbol ||
		typeof payload.runKey !== 'string' ||
		/^[a-f0-9]{64}$/.exec(payload.runKey)?.[0] !== payload.runKey ||
		!isProviderSession(payload.session) ||
		!strategies.has(payload.strategyId) ||
		(payload.direction !== 'bull' && payload.direction !== 'bear') ||
		(payload.grade !== 'S' && payload.grade !== 'A') ||
		!Number.isFinite(payload.score) ||
		payload.score < 80 ||
		payload.score > 100 ||
		!Number.isSafeInteger(payload.rank) ||
		payload.rank < 1 ||
		!payload.coverage ||
		!Number.isSafeInteger(payload.coverage.included) ||
		!Number.isSafeInteger(payload.coverage.requested) ||
		payload.coverage.included < 1 ||
		payload.coverage.requested < payload.coverage.included ||
		!asOf ||
		!published ||
		asOf > published ||
		!Array.isArray(payload.evidence)
	)
		return null;

	const details = new URL('/market-data/watchlist/analysis', origin);
	details.searchParams.set('date', payload.session);
	details.searchParams.set('rankingRun', payload.runKey);
	const evidence = payload.evidence
		.filter(
			({ group, points }) =>
				evidenceGroups.has(group) && Number.isFinite(points) && points >= 0 && points <= 100
		)
		.slice(0, 3);
	return {
		title: `${payload.symbol} · JP · ${payload.direction}`,
		fields: [
			{ name: 'Signal', value: `${payload.strategyId} · ${payload.session}` },
			{
				name: 'Score',
				value: `${payload.score}/100 · ${payload.grade} · Rank ${payload.rank}`
			},
			{
				name: 'Coverage',
				value: `${payload.coverage.included}/${payload.coverage.requested} watchlist symbols`
			},
			{ name: 'As of', value: asOf },
			{ name: 'First published', value: published },
			...evidence.map(({ group, points }) => ({ name: group, value: `${points} points` })),
			{ name: 'Details', value: details.href }
		],
		footer: { text: 'Trendivis technical research · AI review not performed' }
	};
}

export async function boundedLiveAlertJson(
	response: Response,
	signal: AbortSignal
): Promise<Record<string, unknown> | null> {
	const reader = response.body?.getReader();
	if (!reader) return null;
	const stop = () => {
		void reader.cancel().catch(() => undefined);
	};
	if (signal.aborted) stop();
	else signal.addEventListener('abort', stop, { once: true });
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let bytes = 0;
	let text = '';
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > maxBodyBytes) return null;
			text += decoder.decode(chunk.value, { stream: true });
		}
		const value: unknown = JSON.parse(text + decoder.decode());
		return value !== null && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	} finally {
		signal.removeEventListener('abort', stop);
		stop();
	}
}

function retrySeconds(value: unknown): number {
	if (typeof value === 'number' && value >= 0) return value;
	if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) return Number(value);
	return 0;
}

export function liveAlertRateLimit(
	response: Response,
	retryAfter: unknown
): LiveAlertDeliveryResult {
	const seconds = Math.min(
		Math.max(retrySeconds(response.headers.get('retry-after')), retrySeconds(retryAfter)),
		maxRetrySeconds
	);
	return { kind: 'limited', retryAfterMs: seconds > 0 ? Math.ceil(seconds * 1000) : 60_000 };
}

export function liveAlertRejection(status: number): LiveAlertDeliveryResult {
	return status >= 400 && status < 500 && status !== 408
		? { kind: 'failed' }
		: { kind: 'uncertain' };
}

export async function postLiveAlert(
	url: URL,
	message: unknown,
	fetchImpl: typeof fetch,
	classify: (response: Response, signal: AbortSignal) => Promise<LiveAlertDeliveryResult>
): Promise<LiveAlertDeliveryResult> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let fallback: LiveAlertDeliveryResult = { kind: 'uncertain' };
	const limit = new Promise<LiveAlertDeliveryResult>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(fallback);
		}, timeoutMs);
	});
	async function send(): Promise<LiveAlertDeliveryResult> {
		try {
			const response = await fetchImpl(url, {
				method: 'POST',
				// Manual mode blocks redirect hops on older Workers compatibility dates.
				redirect: 'manual',
				credentials: 'omit',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(message),
				signal: controller.signal
			});
			try {
				if (
					response.redirected ||
					response.status === 0 ||
					response.type === 'opaque' ||
					response.type === 'opaqueredirect' ||
					(response.status >= 300 && response.status < 400)
				)
					return { kind: 'uncertain' };
				if (response.status === 429) {
					// Headers establish the rejection even if reading its response body times out.
					fallback = liveAlertRateLimit(response, undefined);
				}
				return await classify(response, controller.signal);
			} finally {
				if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
			}
		} catch {
			return fallback;
		}
	}
	try {
		return await Promise.race([send(), limit]);
	} finally {
		clearTimeout(timer);
	}
}
