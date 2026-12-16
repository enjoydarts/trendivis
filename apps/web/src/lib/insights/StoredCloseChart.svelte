<script lang="ts">
	import {
		CandlestickSeries,
		ColorType,
		CrosshairMode,
		HistogramSeries,
		LineSeries,
		LineStyle,
		createChart,
		type CandlestickData,
		type LineData,
		type ISeriesApi,
		type MouseEventParams,
		type Time,
		type WhitespaceData
	} from 'lightweight-charts';
	import { untrack } from 'svelte';

	let {
		points,
		sessions,
		currency,
		locale,
		label,
		indicator,
		candles = [],
		volumes = [],
		priceStyle = 'line',
		periodLabel,
		focusSession,
		compact = false
	}: {
		points: readonly { session: string; close: number | null }[];
		sessions?: readonly string[];
		currency: string;
		locale: 'ja' | 'en';
		label: string;
		indicator?: {
			label: string;
			mode: 'overlay' | 'pane';
			points: readonly { session: string; value: number | null }[];
		};
		candles?: readonly CandlestickData<string>[];
		volumes?: readonly { time: string; volume: number; positive: boolean | null }[];
		priceStyle?: 'line' | 'candles';
		periodLabel?: string;
		focusSession?: string;
		compact?: boolean;
	} = $props();

	const text = {
		ja: { select: '表示日', missing: '保存価格なし', empty: 'この期間の保存価格はありません。' },
		en: {
			select: 'Selected date',
			missing: 'No stored quote',
			empty: 'No stored prices for this period.'
		}
	};
	const messages = $derived(text[locale]);
	const timeline = $derived(
		sessions?.length ? [...sessions] : points.map(({ session }) => session)
	);
	const prices = $derived(new Map(points.map(({ session, close }) => [session, close])));
	const candlesByDate = $derived(new Map(candles.map((point) => [point.time, point])));
	const volumeByDate = $derived(new Map(volumes.map(({ time, volume }) => [time, volume])));
	const showCandles = $derived(priceStyle === 'candles' && candles.length > 0);
	const showVolume = $derived(volumes.length > 0);
	const indicatorValues = $derived(
		new Map(indicator?.points.map(({ session, value }) => [session, value]))
	);
	const visibleIndicator = $derived(
		indicator && timeline.some((session) => indicatorValues.get(session) != null)
			? indicator
			: undefined
	);
	const initialIndex = $derived.by(() => {
		const focus = focusSession ? timeline.indexOf(focusSession) : -1;
		if (focus >= 0) return focus;
		for (let index = timeline.length - 1; index >= 0; index--) {
			if (prices.get(timeline[index]!) != null) return index;
		}
		return Math.max(0, timeline.length - 1);
	});
	let selectedIndex = $state(0);
	let initialized = false;
	let selectedSession = $derived(timeline[selectedIndex] ?? null);
	let selectedClose = $derived(selectedSession ? (prices.get(selectedSession) ?? null) : null);
	const selectedCandle = $derived(selectedSession ? candlesByDate.get(selectedSession) : undefined);
	const selectedVolume = $derived(selectedSession ? volumeByDate.get(selectedSession) : undefined);
	const selectedIndicatorValue = $derived(
		selectedSession ? indicatorValues.get(selectedSession) : null
	);
	let controller = $state.raw<ReturnType<typeof createStoredChart> | undefined>();
	const formatPrice = (value: number | null) => {
		if (value === null) return messages.missing;
		return currency === 'points'
			? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)} pt`
			: new Intl.NumberFormat(locale, {
					style: 'currency',
					currency,
					maximumFractionDigits: 2
				}).format(value);
	};
	const readout = $derived(
		selectedSession
			? [
					periodLabel ? `${periodLabel} ${selectedSession}` : selectedSession,
					showCandles
						? selectedCandle
							? `始値 ${formatPrice(selectedCandle.open)} · 高値 ${formatPrice(selectedCandle.high)} · 安値 ${formatPrice(selectedCandle.low)} · 終値 ${formatPrice(selectedCandle.close)}`
							: messages.missing
						: formatPrice(selectedClose)
				].join(' · ')
			: messages.empty
	);
	const indicatorReadout = $derived(
		visibleIndicator && selectedIndicatorValue != null
			? `${visibleIndicator.label} ${
					visibleIndicator.mode === 'overlay'
						? formatPrice(selectedIndicatorValue)
						: new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(
								selectedIndicatorValue
							)
				}`
			: null
	);

	function sessionFromTime(time: Time | undefined): string | null {
		if (!time) return null;
		if (typeof time === 'string') return time;
		if (typeof time === 'number') return new Date(time * 1000).toISOString().slice(0, 10);
		return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
	}

	function createStoredChart(host: HTMLElement) {
		const color = (name: string) => getComputedStyle(host).getPropertyValue(name).trim();
		const chart = createChart(host, {
			autoSize: true,
			layout: {
				attributionLogo: false,
				background: { type: ColorType.Solid, color: color('--surface') },
				textColor: color('--muted'),
				fontFamily: color('--font'),
				fontSize: 11
			},
			grid: { vertLines: { color: color('--border') }, horzLines: { color: color('--border') } },
			rightPriceScale: { borderColor: color('--border'), minimumWidth: compact ? 54 : 76 },
			timeScale: {
				borderColor: color('--border'),
				timeVisible: false,
				rightOffset: 2,
				fixLeftEdge: true,
				visible: !compact
			},
			crosshair: { mode: CrosshairMode.Magnet },
			handleScroll: { mouseWheel: false, vertTouchDrag: false },
			handleScale: { mouseWheel: false, axisPressedMouseMove: { price: false, time: true } }
		});
		const priceFormat = {
			type: 'custom' as const,
			minMove: currency === 'JPY' ? 1 : 0.01,
			formatter: formatPrice
		};
		const line = chart.addSeries(LineSeries, {
			color: color('--brand'),
			lineWidth: 2,
			crosshairMarkerRadius: 3,
			priceFormat
		});
		let candleSeries: ISeriesApi<'Candlestick'> | undefined;
		let indicatorLine: ISeriesApi<'Line'> | undefined;
		let volumeBars: ISeriesApi<'Histogram'> | undefined;
		let panelLayout: string | undefined;
		let fittedRange: string | undefined;
		const theme = new MutationObserver(() => {
			chart.applyOptions({
				layout: {
					background: { type: ColorType.Solid, color: color('--surface') },
					textColor: color('--muted')
				},
				grid: { vertLines: { color: color('--border') }, horzLines: { color: color('--border') } },
				rightPriceScale: { borderColor: color('--border') },
				timeScale: { borderColor: color('--border') }
			});
			line.applyOptions({ color: color('--brand') });
			indicatorLine?.applyOptions({ color: color('--warning') });
		});
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
		const onMove = (event: MouseEventParams) => {
			const session = sessionFromTime(event.time);
			const index = session ? timeline.indexOf(session) : -1;
			if (index >= 0) selectedIndex = index;
		};
		chart.subscribeCrosshairMove(onMove);
		chart.subscribeClick(onMove);
		return {
			setData(
				rows: readonly { session: string; close: number | null }[],
				dates: readonly string[],
				candleData: ReadonlyMap<string, CandlestickData<string>>,
				candleMode: boolean
			) {
				const closeByDate = new Map(rows.map(({ session, close }) => [session, close]));
				const seriesData: (LineData<Time> | WhitespaceData<Time>)[] = dates.map((session) => {
					const close = closeByDate.get(session);
					return close === null || close === undefined
						? { time: session as Time }
						: { time: session as Time, value: close };
				});
				line.setData(seriesData);
				line.applyOptions({ visible: !candleMode });
				if (candleMode) {
					candleSeries ??= chart.addSeries(CandlestickSeries, {
						upColor: '#16856b',
						downColor: '#cf4f54',
						wickUpColor: '#16856b',
						wickDownColor: '#cf4f54',
						borderVisible: false,
						priceLineVisible: false,
						priceFormat
					});
					candleSeries.setData(dates.map((time) => candleData.get(time) ?? { time }));
				} else if (candleSeries) {
					chart.removeSeries(candleSeries);
					candleSeries = undefined;
				}
				chart.applyOptions({ localization: { locale, dateFormat: 'yyyy-MM-dd' } });
				const range = `${dates[0]}:${dates.at(-1)}:${dates.length}`;
				if (dates.length && fittedRange !== range) {
					fittedRange = range;
					const visible = compact ? Math.min(55, dates.length) : Math.min(100, dates.length);
					chart.timeScale().setVisibleLogicalRange({
						from: Math.max(0, dates.length - visible) - 0.5,
						to: dates.length + 1
					});
				}
			},
			setPanels(
				series: typeof indicator,
				values: ReadonlyMap<string, number | null>,
				dates: readonly string[],
				volumeData: typeof volumes
			) {
				const hasVolume = volumeData.length > 0;
				const layout = `${hasVolume}:${series?.mode ?? 'none'}`;
				if (layout !== panelLayout) {
					if (indicatorLine) chart.removeSeries(indicatorLine);
					if (volumeBars) chart.removeSeries(volumeBars);
					for (let index = chart.panes().length - 1; index > 0; index--) chart.removePane(index);
					indicatorLine = undefined;
					volumeBars = undefined;
					panelLayout = layout;
					if (hasVolume) {
						volumeBars = chart.addSeries(
							HistogramSeries,
							{
								priceFormat: { type: 'volume' },
								priceLineVisible: false,
								lastValueVisible: false
							},
							1
						);
						chart.panes()[1]?.setStretchFactor(0.35);
					}
					if (series) {
						const paneIndex = series.mode === 'pane' ? (hasVolume ? 2 : 1) : 0;
						indicatorLine = chart.addSeries(
							LineSeries,
							{
								color: color('--warning'),
								lineStyle: LineStyle.Dashed,
								lineWidth: 2,
								priceLineVisible: false,
								lastValueVisible: false
							},
							paneIndex
						);
						if (paneIndex) chart.panes()[paneIndex]?.setStretchFactor(0.5);
					}
				}
				volumeBars?.setData(
					volumeData.map(({ time, volume: value, positive }) => ({
						time,
						value,
						color: positive === null ? '#52768999' : positive ? '#16856b99' : '#cf4f5499'
					}))
				);
				indicatorLine?.setData(
					dates.map((session): LineData<Time> | WhitespaceData<Time> => {
						const value = values.get(session);
						return value == null ? { time: session as Time } : { time: session as Time, value };
					})
				);
			},
			select(index: number) {
				const session = timeline[index];
				const close = session
					? showCandles
						? candlesByDate.get(session)?.close
						: prices.get(session)
					: null;
				if (session && close !== null && close !== undefined)
					chart.setCrosshairPosition(close, session as Time, candleSeries ?? line);
				else chart.clearCrosshairPosition();
			},
			destroy() {
				theme.disconnect();
				chart.remove();
			}
		};
	}

	function attachChart(host: HTMLElement) {
		controller = createStoredChart(host);
		return () => {
			controller?.destroy();
			controller = undefined;
		};
	}

	$effect(() => {
		const initial = initialIndex;
		const length = timeline.length;
		if (!initialized) {
			untrack(() => (selectedIndex = initial));
			initialized = true;
		} else if (untrack(() => selectedIndex) >= length) {
			untrack(() => (selectedIndex = initial));
		}
		controller?.setData(points, timeline, candlesByDate, showCandles);
	});
	$effect(() => controller?.setPanels(visibleIndicator, indicatorValues, timeline, volumes));
</script>

{#if timeline.length}
	{#if !compact}
		<div class="readout" aria-live="polite" aria-atomic="true">
			<time datetime={selectedSession ?? undefined}>{readout}</time>
			{#if indicatorReadout}<span> · {indicatorReadout}</span>{/if}
			{#if selectedVolume != null}<span>
					· 出来高 {selectedVolume.toLocaleString(locale)}株</span
				>{/if}
		</div>
	{/if}
	{#if visibleIndicator || showVolume || showCandles}
		<div class="chart-legend">
			<span><i aria-hidden="true"></i>{showCandles ? 'ローソク足' : '終値'}</span>
			{#if showVolume}<span>出来高</span>{/if}
			{#if visibleIndicator}<span
					><i class="indicator-line" aria-hidden="true"></i>{visibleIndicator.label}</span
				>{/if}
		</div>
	{/if}
	<div
		class:compact
		class:indicator-pane={visibleIndicator?.mode === 'pane'}
		class:volume-pane={showVolume}
		class="chart"
		role="img"
		aria-label={[label, showVolume ? '出来高' : null, visibleIndicator?.label]
			.filter(Boolean)
			.join('と')}
		{@attach attachChart}
	></div>
	{#if !compact}
		<label class="chart-control">
			<span>{messages.select}</span>
			<input
				type="range"
				min="0"
				max={Math.max(0, timeline.length - 1)}
				value={selectedIndex}
				aria-valuetext={readout}
				oninput={(event) => {
					selectedIndex = Number(event.currentTarget.value);
					controller?.select(selectedIndex);
				}}
			/>
		</label>
		<small class="credit"
			><a href="https://www.tradingview.com/">TradingView Lightweight Charts™</a><span
				>Copyright (c) 2025 TradingView, Inc.</span
			></small
		>
	{/if}
{:else if !compact}
	<p class="empty">{messages.empty}</p>
{/if}

<style>
	.chart {
		width: 100%;
		height: 270px;
		min-width: 0;
	}
	.chart.compact {
		width: clamp(45px, 6vw, 94px);
		height: 42px;
		flex: 0 0 clamp(45px, 6vw, 94px);
	}
	.chart.indicator-pane,
	.chart.volume-pane {
		height: 390px;
	}
	.chart.indicator-pane.volume-pane {
		height: 460px;
	}
	.chart-legend {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem 1rem;
		padding-block: 0.25rem;
		color: var(--text);
		font-size: 0.8rem;
	}
	.chart-legend span {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
	}
	.chart-legend i {
		width: 1rem;
		border-top: 2px solid var(--brand);
	}
	.chart-legend .indicator-line {
		border-top: 2px dashed var(--warning);
	}
	.readout {
		padding: 0.25rem 0 0.65rem;
		color: var(--text);
		font-variant-numeric: tabular-nums;
		font-weight: 650;
	}
	.chart-control {
		display: grid;
		gap: 0.3rem;
		margin-top: 0.5rem;
		color: var(--muted);
		font-size: 0.8rem;
	}
	.chart-control input {
		width: 100%;
		accent-color: var(--brand);
	}
	.credit {
		display: flex;
		justify-content: center;
		gap: 0.5rem;
		margin-top: 0.6rem;
		color: var(--muted);
		font-size: 0.65rem;
	}
	.credit a {
		color: inherit;
	}
	.empty {
		color: var(--muted);
	}
	@media (max-width: 680px) {
		.chart {
			height: 220px;
		}
		.chart.compact {
			height: 36px;
		}
	}
	@media (max-width: 430px) {
		.chart:not(.compact) {
			height: 180px;
		}
		.chart.indicator-pane:not(.compact),
		.chart.volume-pane:not(.compact) {
			height: 295px;
		}
		.chart.indicator-pane.volume-pane:not(.compact) {
			height: 350px;
		}
	}
</style>
