<script lang="ts">
	import {
		CandlestickSeries,
		ColorType,
		CrosshairMode,
		HistogramSeries,
		createChart,
		type CandlestickData,
		type HistogramData,
		type Time
	} from 'lightweight-charts';
	import { untrack } from 'svelte';
	import { aggregateStoredOhlc, type OhlcPoint, type OhlcPeriod } from './ohlc-period.ts';
	import ChartPopover from './ChartPopover.svelte';

	let {
		points,
		timeline,
		locale
	}: { points: readonly OhlcPoint[]; timeline?: readonly string[]; locale: 'ja' | 'en' } = $props();
	let period = $state<OhlcPeriod>('day');
	let controller: ReturnType<typeof createChartView> | undefined;

	const daily = $derived(aggregateStoredOhlc(points, 'day'));
	const hasOhlc = $derived(daily.candles.length > 0);
	const hasVolume = $derived(daily.volumes.length > 0);
	const aggregate = $derived(
		period === 'day' ? daily : aggregateStoredOhlc(points, period, timeline)
	);
	const bars = $derived(aggregate.candles);
	const volumeBars = $derived(aggregate.volumes);
	const covered = $derived(daily.candles.length);
	const periodName = $derived(period === 'day' ? '日足' : period === 'week' ? '週足' : '月足');
	const helpTitle = $derived(
		covered === 0
			? '出来高の読み方'
			: hasVolume
				? 'ローソク足と出来高の読み方'
				: 'ローソク足の読み方'
	);

	function createChartView(host: HTMLElement) {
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
			rightPriceScale: { borderColor: color('--border') },
			timeScale: { borderColor: color('--border'), timeVisible: false },
			crosshair: { mode: CrosshairMode.Magnet },
			handleScroll: { mouseWheel: false }
		});
		const candle = hasOhlc
			? chart.addSeries(CandlestickSeries, {
					upColor: '#16856b',
					downColor: '#cf4f54',
					borderVisible: false,
					wickUpColor: '#16856b',
					wickDownColor: '#cf4f54',
					priceLineVisible: false
				})
			: null;
		const volume = hasVolume
			? chart.addSeries(
					HistogramSeries,
					{
						priceScaleId: 'volume',
						priceFormat: { type: 'volume' },
						priceLineVisible: false,
						lastValueVisible: false,
						base: 0
					},
					hasOhlc ? 1 : 0
				)
			: null;
		if (hasVolume)
			chart
				.priceScale('volume')
				.applyOptions({ scaleMargins: { top: 0.1, bottom: 0 }, borderVisible: false });
		const theme = new MutationObserver(() =>
			chart.applyOptions({
				layout: {
					background: { type: ColorType.Solid, color: color('--surface') },
					textColor: color('--muted')
				},
				grid: { vertLines: { color: color('--border') }, horzLines: { color: color('--border') } }
			})
		);
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
		return {
			setData(rows: typeof bars, volumeRows: typeof volumeBars) {
				candle?.setData(
					rows.map(({ time, open, high, low, close }) => ({
						time,
						open,
						high,
						low,
						close
					})) as CandlestickData<Time>[]
				);
				volume?.setData(
					volumeRows.map(({ time, volume: amount, positive }) => ({
						time,
						value: amount,
						color: positive === null ? '#52768999' : positive ? '#16856b99' : '#cf4f5499'
					})) as HistogramData<Time>[]
				);
				chart.applyOptions({ localization: { locale, dateFormat: 'yyyy-MM-dd' } });
				if (rows.length || volumeRows.length) chart.timeScale().fitContent();
			},
			destroy() {
				theme.disconnect();
				chart.remove();
			}
		};
	}
	function attachChart(host: HTMLElement) {
		controller = createChartView(host);
		return () => {
			controller?.destroy();
			controller = undefined;
		};
	}
	$effect(() => {
		const data = bars;
		const volumes = volumeBars;
		untrack(() => controller?.setData(data, volumes));
	});
</script>

{#if covered > 0 || points.some(({ volume }) => volume !== null)}
	<div class="toolbar" role="group" aria-label="ローソク足の期間">
		{#each [{ id: 'day', label: '日足' }, { id: 'week', label: '週足' }, { id: 'month', label: '月足' }] as option (option.id)}
			<button
				type="button"
				aria-pressed={period === option.id}
				disabled={option.id !== 'day' && !timeline?.length}
				onclick={() => (period = option.id as typeof period)}>{option.label}</button
			>
		{/each}
		<span
			>{covered > 0
				? `${covered.toLocaleString(locale === 'ja' ? 'ja-JP' : 'en-US')}日分のOHLC保存価格`
				: `${points.filter(({ volume }) => volume !== null).length.toLocaleString(locale === 'ja' ? 'ja-JP' : 'en-US')}日分の保存出来高`}</span
		>
	</div>
	<ChartPopover id="ohlc-chart-guide" label={helpTitle}>
		{#if covered > 0}
			<p>
				ローソク足は始値・高値・安値・終値を表します。上ヒゲと下ヒゲの先端は期間中の高値と安値です。値上がりした足では実体の下端が始値、上端が終値です。値下がりした足では上下が逆になります。
			</p>
		{:else}
			<p>
				この銘柄は保存出来高を表示しています。価格の四本値がそろうまではローソク足を表示しません。
			</p>
		{/if}
		{#if hasVolume}<p>
				出来高は{period === 'day' ? 'その日に' : 'その期間に'}取引された株数です。
			</p>{/if}
		{#if period !== 'day'}<p>
				{periodName}は、含まれる日足の値を期間ごとにまとめて表示します。
			</p>{/if}
	</ChartPopover>
	<div
		class="chart"
		role="img"
		aria-label={covered > 0 ? `${periodName}ローソク足と出来高` : `${periodName}出来高`}
		{@attach attachChart}
	></div>
	<small
		>{covered > 0
			? `表示範囲内で取引日分のOHLCがそろった${periodName}を表示します。出来高は値がそろう期間のみ集計します。`
			: `${periodName}の保存出来高を表示しています。株価のOHLCは取得されていません。`}</small
	>
{/if}

<style>
	.toolbar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px;
		margin: 18px 0 8px;
	}
	.toolbar button {
		padding: 6px 10px;
		color: var(--muted);
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 7px;
		cursor: pointer;
	}
	.toolbar button[aria-pressed='true'] {
		color: var(--text);
		font-weight: 700;
		border-color: var(--brand);
	}
	.toolbar span {
		margin-left: auto;
		color: var(--muted);
		font-size: 0.78rem;
	}
	.chart {
		width: 100%;
		height: 340px;
	}
	small {
		color: var(--muted);
		line-height: 1.5;
	}
	@media (max-width: 600px) {
		.toolbar span {
			flex-basis: 100%;
			margin-left: 0;
		}
		.chart {
			height: 270px;
		}
	}
</style>
