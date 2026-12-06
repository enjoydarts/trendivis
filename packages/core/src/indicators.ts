import type { Bar, ChartPoint } from '../../contracts/src/index.ts';

export type IndicatorPoint = ChartPoint & {
	ema12: number | null;
	ema26: number | null;
	ema50: number | null;
	bbUpper: number | null;
	bbLower: number | null;
	bbBandwidth: number | null;
	atr14: number | null;
	adx14: number | null;
	donchianHigh: number | null;
	donchianLow: number | null;
	rvol20: number | null;
};

function mean(values: readonly number[]): number {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function movingAverage(values: readonly number[], index: number, period: number): number | null {
	if (index + 1 < period) return null;
	return mean(values.slice(index + 1 - period, index + 1));
}

function smooth(
	values: readonly (number | null)[],
	period: number,
	alpha: number
): (number | null)[] {
	let state: number | null = null;
	let count = 0;
	let sum = 0;

	return values.map((value) => {
		if (value === null) {
			state = null;
			count = 0;
			sum = 0;
		} else if (state === null) {
			count++;
			sum += value;
			if (count === period) state = sum / period;
		} else {
			state += (value - state) * alpha;
		}
		return state;
	});
}

function ema(values: readonly (number | null)[], period: number) {
	return smooth(values, period, 2 / (period + 1));
}

function wilder(values: readonly (number | null)[], period: number) {
	return smooth(values, period, 1 / period);
}

function ratio(value: number | null, base: number | null): number | null {
	if (value === null || base === null || base === 0) return null;
	return value / base;
}

export function calculateIndicators(bars: readonly Bar[]): IndicatorPoint[] {
	const closes = bars.map(({ close }) => close);
	const ema12 = ema(closes, 12);
	const ema26 = ema(closes, 26);
	const ema50 = ema(closes, 50);
	const macd = ema12.map((fast, index) => {
		const slow = ema26[index] ?? null;
		return fast === null || slow === null ? null : fast - slow;
	});
	const macdSignals = ema(macd, 9);

	const moves = bars.map((bar, index) => {
		const previous = bars[index - 1];
		if (!previous) {
			return { trueRange: bar.high - bar.low, gain: null, loss: null, plusDm: null, minusDm: null };
		}
		const up = bar.high - previous.high;
		const down = previous.low - bar.low;
		return {
			trueRange: Math.max(
				bar.high - bar.low,
				Math.abs(bar.high - previous.close),
				Math.abs(bar.low - previous.close)
			),
			gain: Math.max(bar.close - previous.close, 0),
			loss: Math.max(previous.close - bar.close, 0),
			plusDm: up > 0 && up > down ? up : 0,
			minusDm: down > 0 && down > up ? down : 0
		};
	});
	const gains = wilder(
		moves.map(({ gain }) => gain),
		14
	);
	const losses = wilder(
		moves.map(({ loss }) => loss),
		14
	);
	const atr = wilder(
		moves.map(({ trueRange }) => trueRange),
		14
	);
	const adxRanges = wilder(
		moves.map(({ trueRange }, index) => (index === 0 ? null : trueRange)),
		14
	);
	const plusDms = wilder(
		moves.map(({ plusDm }) => plusDm),
		14
	);
	const minusDms = wilder(
		moves.map(({ minusDm }) => minusDm),
		14
	);
	const dx = adxRanges.map((range, index) => {
		const plusDm = plusDms[index] ?? null;
		const minusDm = minusDms[index] ?? null;
		if (plusDm === null || minusDm === null || range === null) return null;
		if (range === 0 || plusDm + minusDm === 0) return 0;
		// The shared smoothed TR denominator cancels from the DI difference/sum.
		return (Math.abs(plusDm - minusDm) / (plusDm + minusDm)) * 100;
	});
	const adx = wilder(dx, 14);

	return bars.map(({ session, open, high, low, close, volume }, index) => {
		const sma20 = movingAverage(closes, index, 20);
		const deviation =
			sma20 === null
				? null
				: Math.sqrt(mean(closes.slice(index - 19, index + 1).map((value) => (value - sma20) ** 2)));
		const gain = gains[index] ?? null;
		const loss = losses[index] ?? null;
		let rsi14 = null;
		if (gain !== null && loss !== null) {
			rsi14 = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
		}
		const previousWindow = bars.slice(Math.max(0, index - 20), index);
		const volumes = previousWindow.flatMap((item) => (item.volume === null ? [] : [item.volume]));
		const hasPreviousWindow = previousWindow.length === 20;
		const macdValue = macd[index] ?? null;
		const macdSignal = macdSignals[index] ?? null;
		return {
			session,
			open,
			high,
			low,
			close,
			volume,
			sma20,
			sma50: movingAverage(closes, index, 50),
			sma200: movingAverage(closes, index, 200),
			ema12: ema12[index] ?? null,
			ema26: ema26[index] ?? null,
			ema50: ema50[index] ?? null,
			rsi14,
			macd: macdValue,
			macdSignal,
			macdHistogram: macdValue === null || macdSignal === null ? null : macdValue - macdSignal,
			bbUpper: sma20 === null || deviation === null ? null : sma20 + 2 * deviation,
			bbLower: sma20 === null || deviation === null ? null : sma20 - 2 * deviation,
			bbBandwidth: ratio(deviation === null ? null : 4 * deviation, sma20),
			atr14: atr[index] ?? null,
			adx14: adx[index] ?? null,
			donchianHigh: hasPreviousWindow ? Math.max(...previousWindow.map((item) => item.high)) : null,
			donchianLow: hasPreviousWindow ? Math.min(...previousWindow.map((item) => item.low)) : null,
			rvol20: ratio(volume, volumes.length === 20 ? mean(volumes) : null)
		};
	});
}
