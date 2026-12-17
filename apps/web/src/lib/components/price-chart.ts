import type { ChartPoint } from '@trendivis/contracts';
import {
	CandlestickSeries,
	ColorType,
	CrosshairMode,
	HistogramSeries,
	LineSeries,
	LineStyle,
	type MouseEventParams,
	createChart,
	createSeriesMarkers
} from 'lightweight-charts';
import type { Locale } from '$lib/ui';

export type PriceChartPoint = Omit<ChartPoint, 'open' | 'high' | 'low'> & {
	open: number | null;
	high: number | null;
	low: number | null;
};

export function priceChartPaneWeights(showIndicators: boolean, showVolume: boolean) {
	const weights = [5];
	if (showVolume) weights.push(1.35);
	if (showIndicators) weights.push(1.7, 2.35);
	return weights;
}
export const timeAxisHeight = 30;
const priceScaleWidth = 68;
const lineColors = {
	sma20: '--chart-a',
	sma50: '--chart-b',
	sma200: '--chart-c',
	rsi14: '--chart-b',
	macd: '--chart-c',
	macdSignal: '--chart-a'
} as const;

function palette(host: HTMLElement) {
	const style = getComputedStyle(host);
	const color = (name: string) => style.getPropertyValue(name).trim();
	return {
		background: color('--surface'),
		text: color('--muted'),
		border: color('--border'),
		brand: color('--brand'),
		up: color('--positive'),
		down: color('--negative'),
		font: color('--font'),
		color
	};
}

export function createPriceChart(
	host: HTMLElement,
	inspect: (index: number) => void,
	showIndicators = true,
	showVolume = true
) {
	let colors = palette(host);
	const chart = createChart(host, {
		autoSize: true,
		layout: {
			attributionLogo: false,
			fontSize: 12,
			fontFamily: colors.font,
			panes: { enableResize: false }
		},
		rightPriceScale: { minimumWidth: priceScaleWidth, tickMarkDensity: 3 },
		timeScale: { minimumHeight: timeAxisHeight, rightOffset: 2, fixLeftEdge: true },
		crosshair: { mode: CrosshairMode.MagnetOHLC },
		handleScroll: { mouseWheel: false, vertTouchDrag: false },
		handleScale: { mouseWheel: false, axisPressedMouseMove: { price: false, time: true } }
	});
	const weights = priceChartPaneWeights(showIndicators, showVolume);
	for (const [index, weight] of weights.entries()) {
		const pane = index === 0 ? chart.panes()[0] : chart.addPane();
		pane?.setStretchFactor(weight);
	}

	const candles = chart.addSeries(CandlestickSeries, { borderVisible: false });
	let closeLine: ReturnType<typeof addCloseLine> | undefined;
	function addCloseLine() {
		return chart.addSeries(LineSeries, { color: colors.brand, lineWidth: 2 });
	}
	const volume = showVolume
		? chart.addSeries(
				HistogramSeries,
				{ priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false },
				1
			)
		: undefined;
	const rsiPane = showVolume ? 2 : 1;
	const macdPane = rsiPane + 1;
	const histogram = showIndicators
		? chart.addSeries(
				HistogramSeries,
				{ lastValueVisible: false, priceLineVisible: false },
				macdPane
			)
		: undefined;
	const indicatorColors = showIndicators ? Object.entries(lineColors) : [];
	const priceLines = indicatorColors.map(([key, variable]) => ({
		key: key as keyof typeof lineColors,
		variable,
		series: chart.addSeries(
			LineSeries,
			{
				lineWidth: 2,
				lastValueVisible: false,
				priceLineVisible: false,
				crosshairMarkerVisible: false,
				...(key === 'rsi14' && {
					priceFormat: { type: 'price', precision: 0, minMove: 1 },
					autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } })
				})
			},
			key === 'rsi14' ? rsiPane : key.startsWith('macd') ? macdPane : 0
		)
	}));
	const rsi = priceLines.find(({ key }) => key === 'rsi14')?.series;
	const referenceLines = rsi
		? [30, 70].map((price) =>
				rsi.createPriceLine({
					price,
					lineStyle: LineStyle.Dashed,
					lineWidth: 1,
					axisLabelVisible: true
				})
			)
		: [];
	if (histogram) {
		referenceLines.push(
			histogram.createPriceLine({
				price: 0,
				lineStyle: LineStyle.Dashed,
				lineWidth: 1,
				axisLabelVisible: false
			})
		);
	}
	candles.priceScale().applyOptions({ scaleMargins: { top: 0.1, bottom: 0.08 } });
	volume?.priceScale().applyOptions({ scaleMargins: { top: 0.36, bottom: 0 } });
	rsi?.priceScale().applyOptions({ scaleMargins: { top: 0.28, bottom: 0.03 } });
	histogram?.priceScale().applyOptions({ scaleMargins: { top: 0.43, bottom: 0.05 } });
	const markers = createSeriesMarkers(candles, [], { autoScale: true });
	let points: PriceChartPoint[] = [];
	let markedSession: string | undefined;
	let crosshairFrame = 0;

	function updateBars() {
		volume?.setData(
			points.map(({ session: time, close, open, volume: value }) =>
				value === null
					? { time }
					: {
							time,
							value,
							color: (open === null || close >= open ? colors.up : colors.down) + '88'
						}
			)
		);
		histogram?.setData(
			points.map(({ session: time, macdHistogram: value }) =>
				value === null
					? { time }
					: { time, value, color: (value >= 0 ? colors.up : colors.down) + '88' }
			)
		);
		markers.setMarkers(
			markedSession
				? [{ time: markedSession, position: 'aboveBar', shape: 'circle', color: colors.brand }]
				: []
		);
	}

	function updateColors() {
		colors = palette(host);
		chart.applyOptions({
			layout: {
				background: { type: ColorType.Solid, color: colors.background },
				textColor: colors.text,
				panes: { separatorColor: colors.border }
			},
			grid: { vertLines: { color: colors.border }, horzLines: { color: colors.border } },
			rightPriceScale: { borderColor: colors.border },
			timeScale: { borderColor: colors.border },
			crosshair: {
				vertLine: { color: colors.text, labelBackgroundColor: colors.text, width: 1 },
				horzLine: { color: colors.text, labelBackgroundColor: colors.text, width: 1 }
			}
		});
		candles.applyOptions({
			upColor: colors.up,
			downColor: colors.down,
			wickUpColor: colors.up,
			wickDownColor: colors.down
		});
		closeLine?.applyOptions({ color: colors.brand });
		for (const { variable, series } of priceLines)
			series.applyOptions({ color: colors.color(variable) });
		for (const line of referenceLines) {
			line.applyOptions({
				color: colors.text,
				axisLabelColor: colors.border,
				axisLabelTextColor: colors.text
			});
		}
		updateBars();
	}

	updateColors();
	const theme = new MutationObserver(updateColors);
	theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
	function inspectBar({ logical, sourceEvent }: MouseEventParams) {
		// Layout changes recalculate the crosshair without any pointer input.
		if (sourceEvent && logical !== undefined && points[logical]) inspect(logical);
	}
	chart.subscribeCrosshairMove(inspectBar);
	chart.subscribeClick(inspectBar);
	const timescale = chart.timeScale();

	return {
		setData(data: PriceChartPoint[], signalDate: string | undefined, locale: Locale) {
			points = data;
			markedSession = signalDate;
			cancelAnimationFrame(crosshairFrame);
			chart.clearCrosshairPosition();
			chart.applyOptions({ localization: { locale, dateFormat: 'yyyy-MM-dd' } });
			const priceFormat = {
				type: 'custom' as const,
				minMove: 0.01,
				formatter: new Intl.NumberFormat(locale, {
					minimumFractionDigits: 2,
					maximumFractionDigits: 2
				}).format
			};
			const candlesData = points.flatMap(({ session: time, open, high, low, close }) =>
				open === null || high === null || low === null ? [] : [{ time, open, high, low, close }]
			);
			const hasOhlc = points.length === candlesData.length;
			candles.applyOptions({ priceFormat, visible: hasOhlc });
			candles.setData(hasOhlc ? candlesData : []);
			if (!hasOhlc) closeLine ??= addCloseLine();
			closeLine?.applyOptions({ priceFormat, visible: !hasOhlc });
			closeLine?.setData(
				hasOhlc ? [] : points.map(({ session: time, close: value }) => ({ time, value }))
			);
			for (const { key, series } of priceLines) {
				series.setData(
					points.map((point, index) => {
						const time = point.session;
						const value = point[key];
						if (value === null) return { time };
						// Line series connect across whitespace. Hide the segment leading into a gap.
						return points[index + 1]?.[key] === null
							? { time, value, color: 'transparent' }
							: { time, value };
					})
				);
			}
			updateBars();
			const visibleBars = Math.max(
				8,
				Math.min(60, Math.floor((host.clientWidth - priceScaleWidth) / 8))
			);
			timescale.setVisibleLogicalRange({
				from: Math.max(0, points.length - visibleBars) - 0.5,
				to: points.length + (points.length < 8 ? 7 - points.length : 1)
			});
		},
		select(index: number) {
			const point = points[index];
			if (!point) return;
			cancelAnimationFrame(crosshairFrame);
			const range = timescale.getVisibleLogicalRange();
			if (range && (index < range.from || index > range.to - 1)) {
				const span = range.to - range.from;
				const from = index < range.from ? index - 0.5 : index - span + 1;
				timescale.setVisibleLogicalRange({ from, to: from + span });
			}
			crosshairFrame = requestAnimationFrame(() => {
				chart.setCrosshairPosition(
					point.close,
					point.session,
					closeLine?.options().visible ? closeLine : candles
				);
			});
		},
		destroy() {
			cancelAnimationFrame(crosshairFrame);
			theme.disconnect();
			chart.remove();
		}
	};
}
