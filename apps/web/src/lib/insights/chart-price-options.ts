import {
	aggregateStoredOhlc,
	ohlcBucketStart,
	type OhlcPoint,
	type OhlcPeriod
} from './ohlc-period.ts';

type ClosePoint = { session: string; close: number | null };
type IndicatorPoint = { session: string; value: number | null };

/** Prepare price, volume, and indicator series on the same selected timeframe. */
export function mergePriceChartSeries({
	prices,
	timeline,
	technical,
	period,
	indicator
}: {
	prices: readonly ClosePoint[];
	timeline: readonly string[];
	technical: readonly OhlcPoint[];
	period: OhlcPeriod;
	indicator: readonly IndicatorPoint[];
}) {
	const priceBySession = new Map(prices.map(({ session, close }) => [session, close]));
	const indicatorBySession = new Map(indicator.map(({ session, value }) => [session, value]));
	const sessions = [...new Set(timeline)].sort();
	const lastByBucket = new Map(
		sessions.map((session) => [ohlcBucketStart(session, period), session])
	);
	const technicalBySession = new Map(technical.map((point) => [point.session, point]));
	const observed = sessions.flatMap((session) => technicalBySession.get(session) ?? []);
	return {
		points: Array.from(lastByBucket, ([session, last]) => ({
			session,
			close: priceBySession.get(last) ?? null
		})),
		sessions: [...lastByBucket.keys()],
		...aggregateStoredOhlc(observed, period, sessions),
		indicator: Array.from(lastByBucket, ([session, last]) => ({
			session,
			value: indicatorBySession.get(last) ?? null
		}))
	};
}
