import { exchangeSessions } from '@trendivis/providers';
import { MarketIndexBackfillStore } from './market-index-backfill-store.ts';
import { captureMarketIndexDate, type MarketIndexEnv } from './market-index-collector.ts';
import type { MarketIndexProvider } from './market-index-store.ts';

const day = 86_400_000;
const retryDelaySeconds = 60;

export type MarketIndexBackfillMessage = { indexBackfill: MarketIndexProvider };

export function indexBackfillProvider(message: unknown): MarketIndexProvider | null {
	if (!message || typeof message !== 'object' || !('indexBackfill' in message)) return null;
	return message.indexBackfill === 'eodhd' || message.indexBackfill === 'jquants'
		? message.indexBackfill
		: null;
}

export async function advanceMarketIndexBackfill(
	env: MarketIndexEnv,
	provider: MarketIndexProvider,
	requestFetch: typeof fetch = globalThis.fetch,
	now: () => Date = () => new Date(),
	onMonthComplete?: (provider: MarketIndexProvider, month: string) => Promise<void>
): Promise<number | null> {
	const cursors = new MarketIndexBackfillStore(env.DB);
	const claim = await cursors.claim(provider, now().getTime());
	if (!claim) return null;
	const { date, fromDate, token } = claim;
	const sessions =
		provider === 'jquants' ? exchangeSessions('JP', date, date, env.calendarYears) : undefined;
	const result =
		sessions?.length === 0
			? 'empty'
			: await captureMarketIndexDate(env, provider, date, { requestFetch, now, backfill: true });
	if (result === 'retry') {
		const time = now().getTime();
		await cursors.defer(provider, token, time + retryDelaySeconds * 1_000, time);
		return retryDelaySeconds;
	}
	const nextDate =
		date > fromDate
			? new Date(Date.parse(date + 'T00:00:00Z') - day).toISOString().slice(0, 10)
			: null;
	const month = date.slice(0, 7);
	if (onMonthComplete && nextDate?.slice(0, 7) !== month) {
		try {
			await onMonthComplete(provider, month);
		} catch {
			const time = now().getTime();
			await cursors.defer(provider, token, time + retryDelaySeconds * 1_000, time);
			console.warn({ event: 'market_index_month_enqueue_failed', provider, month });
			return retryDelaySeconds;
		}
	}
	const time = now().getTime();
	return (await cursors.finish(provider, token, nextDate, time, {
		saved: result !== 'empty',
		missing: result === 'empty'
	})) && nextDate
		? provider === 'jquants' && result !== 'empty'
			? 12
			: 0
		: null;
}
