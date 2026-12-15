export function dailyScreenMetrics(
	chart: readonly { date: string; close: number | null }[],
	volumes: readonly (number | null)[],
	benchmarkChange: number | null | undefined,
	previousAdjustedClose: number | null
) {
	const closes = chart.slice(-30).map(({ close }) => close);
	const recentVolumes = volumes.slice(-30);
	const recent21Volumes = volumes.slice(-21);
	const validPrices = closes.length === 30 && closes.every((value) => value !== null && value > 0);
	const validVolumes =
		recentVolumes.length === 30 &&
		recentVolumes.every((value) => value !== null && Number.isFinite(value) && value > 0);
	const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
	const final21 = closes.slice(-21) as (number | null)[];
	const validTwentyDayWindow =
		final21.length === 21 && final21.every((value) => value !== null && value > 0);
	const logReturns = validTwentyDayWindow
		? (final21 as number[])
				.slice(1)
				.map((value, index) => Math.log(value / (final21 as number[])[index]!))
		: [];
	const logReturnMean = logReturns.length === 20 ? mean(logReturns) : 0;
	const annualizedVolatility20 =
		logReturns.length === 20
			? Math.sqrt(logReturns.reduce((sum, value) => sum + (value - logReturnMean) ** 2, 0) / 19) *
				Math.sqrt(252)
			: null;
	let trendChanged: 'up' | 'down' | 'none' | null = null;
	let trendCross5x25: 'up' | 'down' | 'none' | null = null;
	if (validPrices) {
		trendChanged = 'none';
		const values = closes as number[];
		const priorShort = mean(values.slice(20, 25));
		const currentShort = mean(values.slice(25, 30));
		const priorLong = mean(values.slice(0, 25));
		const currentLong = mean(values.slice(5, 30));
		if (priorShort <= priorLong && currentShort > currentLong) trendChanged = 'up';
		else if (priorShort >= priorLong && currentShort < currentLong) trendChanged = 'down';
		trendCross5x25 = 'none';
		for (let end = values.length - 1; end >= 25 && end >= values.length - 5; end--) {
			const sma5 = mean(values.slice(end - 4, end + 1));
			const sma25 = mean(values.slice(end - 24, end + 1));
			const priorSma5 = mean(values.slice(end - 5, end));
			const priorSma25 = mean(values.slice(end - 25, end));
			if (priorSma5 <= priorSma25 && sma5 > sma25) {
				trendCross5x25 = 'up';
				break;
			}
			if (priorSma5 >= priorSma25 && sma5 < sma25) {
				trendCross5x25 = 'down';
				break;
			}
		}
	}
	const lastClose = closes.at(-1);
	const change =
		lastClose !== null &&
		lastClose !== undefined &&
		previousAdjustedClose &&
		previousAdjustedClose > 0
			? lastClose / previousAdjustedClose - 1
			: null;
	return {
		averageVolume5: validVolumes ? mean(recentVolumes.slice(25, 30) as number[]) : null,
		priorAverageVolume25: validVolumes ? mean(recentVolumes.slice(0, 25) as number[]) : null,
		volumeRatio20:
			recent21Volumes.length === 21 &&
			recent21Volumes
				.slice(0, 20)
				.every((value) => value !== null && Number.isFinite(value) && value >= 0) &&
			recent21Volumes[20] !== null &&
			Number.isFinite(recent21Volumes[20]!) &&
			mean(recent21Volumes.slice(0, 20) as number[]) > 0
				? recent21Volumes[20]! / mean(recent21Volumes.slice(0, 20) as number[])
				: null,
		return5d:
			closes.length >= 6 && closes.slice(-6).every((value) => value !== null && value > 0)
				? closes.at(-1)! / closes.at(-6)! - 1
				: null,
		sma25Change5d:
			closes.length === 30 && closes.slice(-30).every((value) => value !== null && value > 0)
				? mean(closes.slice(5) as number[]) / mean(closes.slice(0, 25) as number[]) - 1
				: null,
		volatility20: annualizedVolatility20,
		trendChanged,
		trendCross5x25,
		benchmarkRelativeChange:
			change !== null && benchmarkChange !== null && benchmarkChange !== undefined
				? change - benchmarkChange
				: null
	};
}
