import { adjustInsightsCloses, calculateIndicators } from '@trendivis/core';
import type { Bar } from '@trendivis/contracts';
import {
	exchangeSessions,
	normalizeJapaneseSplitHistory,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketImportStore } from '../market-import-store.ts';
import { readStoredJpBars } from '../market-jquants-history.ts';
import { UsUniverseStore } from './us-universe-store.ts';

export type PriceAnalysisMarket = 'JP' | 'US';
export type PriceAnalysisPeriod = '1m' | '3m' | '6m' | '1y';

export interface StoredPricePoint {
	session: string;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number;
	volume: number | null;
	sma20: number | null;
	sma50: number | null;
	sma200: number | null;
	rsi14: number | null;
	macd: number | null;
	macdSignal: number | null;
	macdHistogram: number | null;
	ema12: number | null;
	ema26: number | null;
	ema50: number | null;
	bbUpper: number | null;
	bbLower: number | null;
	bbBandwidth: number | null;
	atr14: number | null;
	adx14: number | null;
	rvol20: number | null;
	sma20DeviationPct: number | null;
	sma50DeviationPct: number | null;
	sma200DeviationPct: number | null;
	high52w: number | null;
	low52w: number | null;
	high52wDeviationPct: number | null;
	low52wDeviationPct: number | null;
	return21dPct: number | null;
	return63dPct: number | null;
	return126dPct: number | null;
	return252dPct: number | null;
	volatility20dPct: number | null;
	volatility60dPct: number | null;
	volatility252dPct: number | null;
	// Versioned v1 additions. Existing fields remain stable for current consumers.
	sma5: number | null;
	sma25: number | null;
	sma75: number | null;
	roc5Pct: number | null;
	roc20Pct: number | null;
	stochasticK14: number | null;
	stochasticD3: number | null;
	obv: number | null;
	atrPct: number | null;
	plusDi14: number | null;
	minusDi14: number | null;
	swingHigh3: number | null;
	swingHigh3Session: string | null;
	swingLow3: number | null;
	swingLow3Session: string | null;
}

export const PRICE_ANALYSIS_INDICATOR_VERSION = 'trendivis-indicators-v1';

const emptyMetrics = (): Record<string, number | null> => ({
	ema12: null,
	ema26: null,
	ema50: null,
	bbUpper: null,
	bbLower: null,
	bbBandwidth: null,
	atr14: null,
	adx14: null,
	rvol20: null,
	sma20DeviationPct: null,
	sma50DeviationPct: null,
	sma200DeviationPct: null,
	high52w: null,
	low52w: null,
	high52wDeviationPct: null,
	low52wDeviationPct: null,
	return21dPct: null,
	return63dPct: null,
	return126dPct: null,
	return252dPct: null,
	volatility20dPct: null,
	volatility60dPct: null,
	volatility252dPct: null,
	sma5: null,
	sma25: null,
	sma75: null,
	roc5Pct: null,
	roc20Pct: null,
	stochasticK14: null,
	stochasticD3: null,
	obv: null,
	atrPct: null,
	plusDi14: null,
	minusDi14: null,
	swingHigh3: null,
	swingHigh3Session: null,
	swingLow3: null,
	swingLow3Session: null
});

type V1Row = {
	session: string;
	close: number;
	volume: number | null;
	high?: number | null;
	low?: number | null;
};

/** Additional v1 metrics shared by OHLCV and close-only series. Missing OHLC stays null. */
function v1Metrics<T extends V1Row>(rows: readonly T[], index: number, atr14: number | null) {
	const row = rows[index]!;
	const sma = (period: number) =>
		index + 1 < period
			? null
			: rows.slice(index + 1 - period, index + 1).reduce((sum, item) => sum + item.close, 0) /
				period;
	const roc = (period: number) =>
		index < period || rows[index - period]!.close === 0
			? null
			: (row.close / rows[index - period]!.close - 1) * 100;
	let obv = 0;
	for (let i = 1; i <= index; i++) {
		const prev = rows[i - 1]!;
		const current = rows[i]!;
		if (current.volume === null || prev.close === current.close) continue;
		obv += Math.sign(current.close - prev.close) * current.volume;
	}
	const kAt = (at: number) => {
		if (at < 13) return null;
		const window = rows.slice(at - 13, at + 1);
		if (window.some((item) => item.high == null || item.low == null)) return null;
		const highest = Math.max(...window.map((item) => item.high!));
		const lowest = Math.min(...window.map((item) => item.low!));
		return highest === lowest ? null : ((rows[at]!.close - lowest) / (highest - lowest)) * 100;
	};
	const k = kAt(index);
	const priorKs = [index - 2, index - 1, index].map(kAt);
	const stochasticD3 = priorKs.every((value) => value !== null)
		? priorKs.reduce<number>((sum, value) => sum + value!, 0) / 3
		: null;
	let plusDi14: number | null = null;
	let minusDi14: number | null = null;
	if (
		index >= 14 &&
		rows.slice(0, index + 1).every((item) => item.high != null && item.low != null)
	) {
		let plus = 0,
			minus = 0,
			tr = 0;
		for (let i = 1; i <= 14; i++) {
			const current = rows[i]!,
				previous = rows[i - 1]!;
			const up = current.high! - previous.high!;
			const down = previous.low! - current.low!;
			plus += up > 0 && up > down ? up : 0;
			minus += down > 0 && down > up ? down : 0;
			tr += Math.max(
				current.high! - current.low!,
				Math.abs(current.high! - previous.close),
				Math.abs(current.low! - previous.close)
			);
		}
		for (let i = 15; i <= index; i++) {
			const current = rows[i]!,
				previous = rows[i - 1]!;
			const up = current.high! - previous.high!;
			const down = previous.low! - current.low!;
			plus = plus - plus / 14 + (up > 0 && up > down ? up : 0);
			minus = minus - minus / 14 + (down > 0 && down > up ? down : 0);
			tr =
				tr -
				tr / 14 +
				Math.max(
					current.high! - current.low!,
					Math.abs(current.high! - previous.close),
					Math.abs(current.low! - previous.close)
				);
		}
		if (tr > 0) {
			plusDi14 = (plus / tr) * 100;
			minusDi14 = (minus / tr) * 100;
		}
	}
	const pivotIndex = index - 3;
	let swingHigh3: number | null = null,
		swingHigh3Session: string | null = null;
	let swingLow3: number | null = null,
		swingLow3Session: string | null = null;
	if (
		pivotIndex >= 3 &&
		rows.slice(pivotIndex - 3, index + 1).every((item) => item.high != null && item.low != null)
	) {
		const pivot = rows[pivotIndex]!;
		const left = rows.slice(pivotIndex - 3, pivotIndex),
			right = rows.slice(pivotIndex + 1, index + 1);
		if (
			left.every((item) => pivot.high! > item.high!) &&
			right.every((item) => pivot.high! >= item.high!)
		) {
			swingHigh3 = pivot.high!;
			swingHigh3Session = pivot.session;
		}
		if (
			left.every((item) => pivot.low! < item.low!) &&
			right.every((item) => pivot.low! <= item.low!)
		) {
			swingLow3 = pivot.low!;
			swingLow3Session = pivot.session;
		}
	}
	return {
		sma5: sma(5),
		sma25: sma(25),
		sma75: sma(75),
		roc5Pct: roc(5),
		roc20Pct: roc(20),
		stochasticK14: k,
		stochasticD3,
		obv: rows.slice(0, index + 1).some((item) => item.volume === null) ? null : obv,
		atrPct: atr14 === null || row.close === 0 ? null : (atr14 / row.close) * 100,
		plusDi14,
		minusDi14,
		swingHigh3,
		swingHigh3Session,
		swingLow3,
		swingLow3Session
	};
}

export function calculatePriceAnalysisV1Metrics<T extends V1Row>(
	rows: readonly T[],
	atr14: readonly (number | null)[] = []
) {
	return rows.map((_, index) => v1Metrics(rows, index, atr14[index] ?? null));
}

function enrichCloseMetrics<T extends V1Row>(
	rows: readonly T[],
	index: number,
	base: Record<string, number | null>
) {
	const close = rows[index]!.close;
	const pct = (value: number | null) =>
		value === null || close === 0 ? null : (close / value - 1) * 100;
	const window = (period: number) =>
		index + 1 >= period ? rows.slice(index + 1 - period, index + 1) : [];
	const sma = (period: number) => {
		const values = window(period);
		return values.length === period
			? values.reduce((sum, row) => sum + row.close, 0) / period
			: null;
	};
	const pastReturn = (period: number) =>
		index >= period && rows[index - period]!.close > 0
			? (close / rows[index - period]!.close - 1) * 100
			: null;
	const volatility = (period: number) => {
		if (index < period) return null;
		const returns = rows
			.slice(index - period + 1, index + 1)
			.map((row, offset) => Math.log(row.close / rows[index - period + offset]!.close));
		const avg = returns.reduce((sum, value) => sum + value, 0) / returns.length;
		return (
			Math.sqrt(
				returns.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (returns.length - 1)
			) *
			Math.sqrt(252) *
			100
		);
	};
	const w52 = window(252);
	const hasHlc =
		w52.length === 252 &&
		w52.every((row) => {
			const hlc = row as T & { high?: number | null; low?: number | null };
			return hlc.high != null && hlc.low != null;
		});
	const highs = hasHlc ? w52.map((row) => (row as T & { high: number }).high) : [];
	const lows = hasHlc ? w52.map((row) => (row as T & { low: number }).low) : [];
	const volumes = index >= 20 ? rows.slice(index - 20, index).map((row) => row.volume) : [];
	const avgVolume =
		volumes.length === 20 && volumes.every((value) => value !== null)
			? volumes.reduce<number>((sum, value) => sum + value!, 0) / 20
			: null;
	return {
		...base,
		...v1Metrics(rows as readonly V1Row[], index, base.atr14 ?? null),
		rvol20:
			avgVolume !== null && avgVolume > 0 && rows[index]!.volume !== null
				? rows[index]!.volume! / avgVolume
				: null,
		sma20DeviationPct: pct(sma(20)),
		sma50DeviationPct: pct(sma(50)),
		sma200DeviationPct: pct(sma(200)),
		high52w: hasHlc ? Math.max(...highs) : null,
		low52w: hasHlc ? Math.min(...lows) : null,
		high52wDeviationPct: hasHlc ? pct(Math.max(...highs)) : null,
		low52wDeviationPct: hasHlc ? pct(Math.min(...lows)) : null,
		return21dPct: pastReturn(21),
		return63dPct: pastReturn(63),
		return126dPct: pastReturn(126),
		return252dPct: pastReturn(252),
		volatility20dPct: volatility(20),
		volatility60dPct: volatility(60),
		volatility252dPct: volatility(252)
	};
}

const indicatorKeys = [
	'sma20',
	'sma50',
	'sma200',
	'rsi14',
	'macd',
	'macdSignal',
	'macdHistogram',
	'ema12',
	'ema26',
	'ema50',
	'bbUpper',
	'bbLower',
	'bbBandwidth',
	'atr14',
	'adx14',
	'rvol20',
	'sma20DeviationPct',
	'sma50DeviationPct',
	'sma200DeviationPct',
	'high52w',
	'low52w',
	'high52wDeviationPct',
	'low52wDeviationPct',
	'return21dPct',
	'return63dPct',
	'return126dPct',
	'return252dPct',
	'volatility20dPct',
	'volatility60dPct',
	'volatility252dPct',
	'sma5',
	'sma25',
	'sma75',
	'roc5Pct',
	'roc20Pct',
	'stochasticK14',
	'stochasticD3',
	'obv',
	'atrPct',
	'plusDi14',
	'minusDi14',
	'swingHigh3',
	'swingLow3'
] as const;
type IndicatorKey = (typeof indicatorKeys)[number];

export function latestPriceIndicators(points: readonly StoredPricePoint[]) {
	const indicators: Partial<Record<IndicatorKey, { session: string; value: number }>> = {};
	for (const key of indicatorKeys) {
		const point = points.findLast((point) => point[key] !== null);
		const value = point?.[key];
		if (point && value != null) indicators[key] = { session: point.session, value };
	}
	return indicators;
}

export interface StoredPriceAnalysis {
	market: PriceAnalysisMarket;
	period: PriceAnalysisPeriod;
	from: string;
	to: string;
	basis: 'split_adjusted' | 'raw';
	priceFields: 'ohlcv' | 'close_volume';
	indicatorVersion: typeof PRICE_ANALYSIS_INDICATOR_VERSION;
	points: StoredPricePoint[];
	timeline: string[] | null;
	expectedSessions: number | null;
	missingSessions: number | null;
	latest: StoredPricePoint | null;
}

const periodMonths: Record<PriceAnalysisPeriod, number> = { '1m': 1, '3m': 3, '6m': 6, '1y': 12 };

export function isPriceAnalysisPeriod(value: string | null): value is PriceAnalysisPeriod {
	return value !== null && Object.hasOwn(periodMonths, value);
}

export function priceAnalysisRange(
	session: string,
	period: PriceAnalysisPeriod,
	{ includeStart = false } = {}
) {
	const date = new Date(`${session}T00:00:00.000Z`);
	const dayOfMonth = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() - periodMonths[period]);
	const finalDayOfMonth = new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)
	).getUTCDate();
	date.setUTCDate(Math.min(dayOfMonth, finalDayOfMonth) + (includeStart ? 0 : 1));
	return { from: date.toISOString().slice(0, 10), to: session };
}

/** Close-only indicators keep US results honest because the stored EODHD capture has no OHLC. */
export function calculateCloseOnlyIndicators(
	series: readonly { session: string; close: number; volume: number | null }[],
	expectedSessions?: readonly string[]
): StoredPricePoint[] {
	const segments = splitKnownGaps(series, expectedSessions);
	return segments.flatMap((segment) => calculateCloseOnlySegment(segment));
}

function calculateCloseOnlySegment(
	series: readonly { session: string; close: number; volume: number | null }[]
): StoredPricePoint[] {
	const ema = (values: readonly (number | null)[], period: number) => {
		let current: number | null = null;
		let count = 0;
		let seed = 0;
		return values.map((value) => {
			if (value === null) {
				current = null;
				count = 0;
				seed = 0;
			} else if (current === null) {
				seed += value;
				count++;
				if (count === period) current = seed / period;
			} else current += (value - current) * (2 / (period + 1));
			return current;
		});
	};
	const closes = series.map(({ close }) => close);
	const mean = (values: readonly number[]) =>
		values.reduce((sum, value) => sum + value, 0) / values.length;
	const sma = (index: number, period: number) =>
		index + 1 < period ? null : mean(closes.slice(index + 1 - period, index + 1));
	const gains = series.map((item, index) =>
		index === 0 ? null : Math.max(item.close - series[index - 1]!.close, 0)
	);
	const losses = series.map((item, index) =>
		index === 0 ? null : Math.max(series[index - 1]!.close - item.close, 0)
	);
	const wilder = (values: readonly (number | null)[], period: number) => {
		let current: number | null = null;
		let count = 0;
		let seed = 0;
		return values.map((value) => {
			if (value === null) return null;
			if (current === null) {
				seed += value;
				count++;
				if (count === period) current = seed / period;
			} else current += (value - current) / period;
			return current;
		});
	};
	const averageGains = wilder(gains, 14);
	const averageLosses = wilder(losses, 14);
	const rsi = series.map((_, index) => {
		const gain = averageGains[index];
		const loss = averageLosses[index];
		if (gain == null || loss == null) return null;
		return loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
	});
	const fast = ema(closes, 12);
	const slow = ema(closes, 26);
	const macd = fast.map((value, index) =>
		value === null || slow[index] === null ? null : value - slow[index]!
	);
	const signal = ema(macd, 9);
	const ema50 = ema(closes, 50);
	return series.map((item, index) => {
		const avg = index >= 19 ? mean(closes.slice(index - 19, index + 1)) : null;
		const deviation =
			avg === null
				? null
				: Math.sqrt(mean(closes.slice(index - 19, index + 1).map((value) => (value - avg) ** 2)));
		const base = {
			ema12: fast[index] ?? null,
			ema26: slow[index] ?? null,
			ema50: ema50[index] ?? null,
			bbUpper: avg === null || deviation === null ? null : avg + 2 * deviation,
			bbLower: avg === null || deviation === null ? null : avg - 2 * deviation,
			bbBandwidth: avg === null || deviation === null || avg === 0 ? null : (4 * deviation) / avg,
			atr14: null,
			adx14: null,
			rsi14: rsi[index] ?? null,
			macd: macd[index] ?? null,
			macdSignal: signal[index] ?? null,
			macdHistogram:
				macd[index] === null || signal[index] === null ? null : macd[index]! - signal[index]!
		};
		return {
			session: item.session,
			open: null,
			high: null,
			low: null,
			close: item.close,
			volume: item.volume,
			sma20: sma(index, 20),
			sma50: sma(index, 50),
			sma200: sma(index, 200),
			...base,
			...enrichCloseMetrics(series, index, { ...emptyMetrics(), ...base })
		} as StoredPricePoint;
	});
}

function splitKnownGaps<T extends { session: string }>(
	rows: readonly T[],
	expectedSessions?: readonly string[]
): T[][] {
	if (rows.length === 0) return [];
	if (!expectedSessions) return [[...rows]];
	const sessionPositions = new Map(expectedSessions.map((session, index) => [session, index]));
	const segments: T[][] = [];
	let segment: T[] = [];
	let previousPosition: number | undefined;
	for (const row of rows) {
		const position = sessionPositions.get(row.session);
		if (position === undefined) {
			if (segment.length) segments.push(segment);
			segment = [];
			segments.push([row]);
			previousPosition = undefined;
			continue;
		}
		if (previousPosition !== undefined && position !== previousPosition + 1) {
			if (segment.length) segments.push(segment);
			segment = [];
		}
		segment.push(row);
		previousPosition = position;
	}
	if (segment.length) segments.push(segment);
	return segments;
}

function indicatorPoints(
	bars: readonly Bar[],
	expectedSessions?: readonly string[],
	allowHlc = false
): StoredPricePoint[] {
	return splitKnownGaps(bars, expectedSessions).flatMap((segment) =>
		calculateIndicators(segment).map(
			(point, index) =>
				({
					...enrichCloseMetrics(segment, index, {
						...emptyMetrics(),
						ema12: point.ema12,
						ema26: point.ema26,
						ema50: point.ema50,
						bbUpper: point.bbUpper,
						bbLower: point.bbLower,
						bbBandwidth: point.bbBandwidth,
						atr14: allowHlc ? point.atr14 : null,
						adx14: allowHlc ? point.adx14 : null,
						rvol20: point.rvol20
					}),
					...v1Metrics(segment as readonly V1Row[], index, allowHlc ? point.atr14 : null),
					session: point.session,
					open: point.open,
					high: point.high,
					low: point.low,
					close: point.close,
					volume: point.volume,
					sma20: point.sma20,
					sma50: point.sma50,
					sma200: point.sma200,
					rsi14: point.rsi14,
					macd: point.macd,
					macdSignal: point.macdSignal,
					macdHistogram: point.macdHistogram
				}) as StoredPricePoint
		)
	);
}

export function splitAdjustedUsHlcPoints(
	basePoints: readonly StoredPricePoint[],
	history: Awaited<ReturnType<UsUniverseStore['readHistoricalBars']>>,
	asOf: string,
	expectedSessions?: readonly string[]
) {
	const positions = new Map(expectedSessions?.map((session, index) => [session, index]) ?? []);
	const splitFactor = (date: string) => {
		let factor = 1;
		const seen = new Set<string>();
		for (const split of history.splits) {
			if (split.session <= date || split.session > asOf) continue;
			if (seen.has(split.session) || !Number.isFinite(split.priceFactor) || split.priceFactor <= 0)
				return null;
			seen.add(split.session);
			factor *= split.priceFactor;
		}
		return Number.isFinite(factor) && factor > 0 ? factor : null;
	};
	const rows = history.bars.map((bar) => {
		const factor = splitFactor(bar.session);
		if (factor === null || bar.open == null || bar.high == null || bar.low == null) return null;
		const open = bar.open * factor,
			high = bar.high * factor,
			low = bar.low * factor,
			close = bar.close * factor;
		if (
			![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) ||
			low > Math.min(open, close) ||
			high < Math.max(open, close)
		)
			return null;
		return {
			session: bar.session,
			open,
			high,
			low,
			close,
			volume: bar.volume,
			adjustedClose: null,
			availableAt: `${bar.session}T00:00:00.000Z`,
			basis: 'split_adjusted' as const,
			revision: 'stored-eodhd-v1'
		} satisfies Bar;
	});
	const bySession = new Map<string, StoredPricePoint>();
	let segment: Bar[] = [];
	let previousPosition: number | undefined;
	const flush = () => {
		if (!segment.length) return;
		for (const point of calculateIndicators(segment)) {
			const base = {
				...emptyMetrics(),
				ema12: point.ema12,
				ema26: point.ema26,
				ema50: point.ema50,
				bbUpper: point.bbUpper,
				bbLower: point.bbLower,
				bbBandwidth: point.bbBandwidth,
				atr14: point.atr14,
				adx14: point.adx14,
				rvol20: point.rvol20
			};
			const index = segment.findIndex(({ session }) => session === point.session);
			const enriched = enrichCloseMetrics(segment, index, base);
			bySession.set(point.session, {
				...basePoints.find(({ session }) => session === point.session)!,
				...enriched,
				...v1Metrics(segment, index, point.atr14),
				open: point.open,
				high: point.high,
				low: point.low,
				atr14: point.atr14,
				adx14: point.adx14
			});
		}
		segment = [];
	};
	for (const row of rows) {
		if (!row) {
			flush();
			previousPosition = undefined;
			continue;
		}
		const position = positions.get(row.session);
		const knownGap =
			position !== undefined && previousPosition !== undefined && position !== previousPosition + 1;
		if (knownGap) flush();
		segment.push(row);
		previousPosition = position;
	}
	if (segment.length) flush();
	const adjusted = basePoints.map((point) => bySession.get(point.session) ?? point);
	return adjusted.map((point, index) => ({
		...point,
		...v1Metrics(adjusted as readonly V1Row[], index, point.atr14)
	}));
}

/** Reads only stored company captures. This function never creates a provider client. */
export async function readStoredPriceAnalysis(input: {
	db: D1Database;
	bucket: R2Bucket;
	market: PriceAnalysisMarket;
	instrumentId: string;
	session: string;
	period: PriceAnalysisPeriod;
	range?: { from: string; to: string };
	calendarYears?: ExchangeCalendarYears;
}): Promise<StoredPriceAnalysis> {
	const range = input.range ?? priceAnalysisRange(input.session, input.period);
	if (range.from > range.to || range.to > input.session)
		throw new RangeError('Price analysis range cannot include sessions after its as-of date');
	const sessions = exchangeSessions(input.market, range.from, range.to, input.calendarYears);
	const expectedSessionDates = sessions?.map(({ date }) => date);
	let basis: StoredPriceAnalysis['basis'] = 'raw';
	let points: StoredPricePoint[];
	let priceFields: StoredPriceAnalysis['priceFields'];
	if (input.market === 'JP') {
		const archive = await readStoredJpBars(
			new MarketImportStore(input.db, input.bucket),
			input.instrumentId,
			range.from,
			range.to
		);
		const rawBars = archive?.bars ?? [];
		const adjusted = archive ? normalizeJapaneseSplitHistory(archive.instrument, rawBars) : null;
		const adjustedBars = adjusted ?? [];
		const adjustedValid =
			rawBars.length > 0 &&
			adjustedBars.length === rawBars.length &&
			adjustedBars.every(
				(bar) => bar.open !== null && bar.high !== null && bar.low !== null && bar.close !== null
			);
		const bars: Bar[] = adjustedValid
			? rawBars.map((bar, index) => ({
					...bar,
					open: adjustedBars[index]!.open!,
					high: adjustedBars[index]!.high!,
					low: adjustedBars[index]!.low!,
					close: adjustedBars[index]!.close!,
					volume: adjustedBars[index]!.volume,
					basis: 'split_adjusted' as const
				}))
			: rawBars;
		basis = adjustedValid ? 'split_adjusted' : 'raw';
		priceFields = 'ohlcv';
		points = indicatorPoints(bars, expectedSessionDates, adjustedValid);
	} else if (/^eodhd:US:[0-9A-Z._-]{1,64}$/.test(input.instrumentId)) {
		const archive = await new MarketImportStore(input.db, input.bucket).history(
			input.instrumentId,
			400,
			range
		);
		const latestBasis = archive?.bars.at(-1)?.basis;
		basis = latestBasis === 'split_adjusted' ? 'split_adjusted' : 'raw';
		priceFields = 'ohlcv';
		points = indicatorPoints(
			archive?.bars.filter((bar) => bar.basis === basis) ?? [],
			expectedSessionDates,
			basis === 'split_adjusted'
		);
	} else {
		if (!/^us:[A-Za-z0-9._:-]{1,128}$/.test(input.instrumentId))
			throw new Error('Invalid US security ID');
		const history = await new UsUniverseStore(input.db, input.bucket).readHistoricalBars(
			input.instrumentId.slice('us:'.length),
			range.from,
			range.to
		);
		const splitCovered =
			history.from !== null &&
			history.from <= range.from &&
			history.to !== null &&
			history.to >= range.to;
		const raw = history.bars.map(({ session, close }) => ({ date: session, close }));
		const closes = splitCovered ? adjustInsightsCloses(raw, history.splits, range.to) : raw;
		basis = splitCovered ? 'split_adjusted' : 'raw';
		priceFields = 'close_volume';
		const volume = new Map(history.bars.map(({ session, volume }) => [session, volume]));
		points = calculateCloseOnlyIndicators(
			closes.flatMap(({ date, close }) =>
				close === null ? [] : [{ session: date, close, volume: volume.get(date) ?? null }]
			),
			expectedSessionDates
		);
		if (
			splitCovered &&
			history.bars.some(
				({ open, high, low }) => open !== undefined && high !== undefined && low !== undefined
			)
		) {
			points = splitAdjustedUsHlcPoints(points, history, range.to, expectedSessionDates);
			if (
				points.length > 0 &&
				points.every(({ open, high, low }) => open !== null && high !== null && low !== null)
			)
				priceFields = 'ohlcv';
		}
	}
	const expectedSessions = sessions?.length ?? null;
	return {
		market: input.market,
		period: input.period,
		...range,
		basis,
		priceFields,
		indicatorVersion: PRICE_ANALYSIS_INDICATOR_VERSION,
		points,
		timeline: expectedSessionDates ?? null,
		expectedSessions,
		missingSessions:
			expectedSessions === null ? null : Math.max(0, expectedSessions - points.length),
		latest: points.at(-1) ?? null
	};
}
