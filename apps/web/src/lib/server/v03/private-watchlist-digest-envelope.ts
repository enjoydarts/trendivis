import { isProviderSession } from '@trendivis/providers';
import type { PrivateWatchlistAlertPayload } from './private-watchlist-alert-store.ts';
import { isLiveAlertOrigin, liveAlertContext } from './private-watchlist-live-transport.ts';

export interface PrivateWatchlistDigestPayload {
	kind: 'daily_digest';
	slotDay: string;
	count: number;
	highlights: PrivateWatchlistAlertPayload[];
}

export type PrivateWatchlistNotification =
	PrivateWatchlistAlertPayload | PrivateWatchlistDigestPayload;
type HighlightContext = NonNullable<ReturnType<typeof liveAlertContext>>;

export function isWatchlistDigest(payload: unknown): payload is PrivateWatchlistDigestPayload {
	return (
		!!payload && typeof payload === 'object' && 'kind' in payload && payload.kind === 'daily_digest'
	);
}

export function watchlistDigestHighlights(payload: PrivateWatchlistDigestPayload, origin: string) {
	if (
		!isLiveAlertOrigin(origin) ||
		!isWatchlistDigest(payload) ||
		!isProviderSession(payload.slotDay) ||
		!Number.isSafeInteger(payload.count) ||
		payload.count < 1 ||
		payload.count > 100 ||
		!Array.isArray(payload.highlights) ||
		payload.highlights.length !== Math.min(payload.count, 5)
	)
		return null;

	const entries: {
		signal: PrivateWatchlistAlertPayload;
		context: HighlightContext;
		rankingUrl: string;
	}[] = [];
	for (const signal of payload.highlights) {
		let context: ReturnType<typeof liveAlertContext>;
		try {
			context = liveAlertContext(signal, origin);
		} catch {
			return null;
		}
		const rankingUrl = context?.fields.find(({ name }) => name === 'Details')?.value;
		if (!context || !rankingUrl || rankingUrl.length > 512) return null;
		entries.push({ signal, context, rankingUrl });
	}
	return entries;
}

const mockOrigin = 'https://mock.invalid';
export function watchlistDigestContext(
	payload: PrivateWatchlistDigestPayload,
	origin: string | null = null
): HighlightContext | null {
	const entries = watchlistDigestHighlights(payload, origin ?? mockOrigin);
	if (!entries) return null;
	return {
		title: `JP watchlist · Daily digest · ${payload.slotDay}`,
		fields: [
			{ name: 'Signals', value: `${payload.count} · ${entries.length} shown` },
			...entries.map(({ signal, rankingUrl }) => ({
				name: `${signal.symbol} · ${signal.direction} · ${signal.grade}`,
				value: [
					`${signal.score}/100 · Rank ${signal.rank} · ${signal.strategyId} · ${signal.session}`,
					origin ? rankingUrl : rankingUrl.slice(mockOrigin.length)
				].join('\n')
			}))
		],
		footer: {
			text: origin
				? 'Trendivis technical research · AI review not performed'
				: 'Trendivis research preview · AI review not performed · Mock delivery'
		}
	};
}

export function watchlistNotificationContext(
	payload: PrivateWatchlistNotification,
	origin: string
): HighlightContext | null {
	return isWatchlistDigest(payload)
		? watchlistDigestContext(payload, origin)
		: liveAlertContext(payload, origin);
}
