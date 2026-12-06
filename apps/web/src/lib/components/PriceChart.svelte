<script lang="ts">
	import { messages, number, type Locale } from '$lib/ui';
	import type { ChartPoint } from '@trendivis/contracts';

	let {
		daily,
		weekly,
		session,
		currency,
		locale
	}: {
		daily: ChartPoint[];
		weekly: ChartPoint[];
		session: string;
		currency: string;
		locale: Locale;
	} = $props();
	let timeframe = $state<'daily' | 'weekly'>('daily');
	let selection = $state<number | null>(null);
	let chartWidth = $state(0);
	let t = $derived(messages[locale]);
	let points = $derived((timeframe === 'daily' ? daily : weekly).slice(-60));
	let tick = $derived(points[selection ?? points.length - 1]);
	let selectedIndex = $derived(selection ?? points.length - 1);

	let width = $derived(Math.max(275, chartWidth || 740));
	const plotStart = 7;
	let plotEnd = $derived(width - 64);
	let plotWidth = $derived(plotEnd - plotStart);
	const plotTop = 19;
	const priceBottom = 172;
	const volumeBottom = 223;
	const rsiTop = 246;
	const rsiBottom = 292;
	const macdTop = 310;
	const macdBottom = 362;
	const height = 392;

	const movingAverages = [
		{ key: 'sma20', label: 'SMA 20', line: 'sma20' },
		{ key: 'sma50', label: 'SMA 50', line: 'sma50' },
		{ key: 'sma200', label: 'SMA 200', line: 'sma200' }
	] as const;
	const priceTicks = [0, 0.25, 0.5, 0.75, 1];

	let spread = $derived.by(() => {
		const values = points.flatMap((point) =>
			[point.low, point.high, point.sma20, point.sma50, point.sma200].filter(
				(value) => value !== null
			)
		);
		if (!values.length) return { low: 0, high: 1 };
		const minimum = Math.min(...values);
		const maximum = Math.max(...values);
		const padding = (maximum - minimum || Math.max(1, Math.abs(maximum) * 0.04)) * 0.07;
		return { low: minimum - padding, high: maximum + padding };
	});

	let step = $derived(plotWidth / Math.max(1, points.length));
	let maxVolume = $derived(Math.max(1, ...points.map((point) => point.volume ?? 0)));
	let maxMacd = $derived(
		Math.max(
			0.000001,
			...points.flatMap((point) =>
				[point.macd, point.macdSignal, point.macdHistogram].map((value) => Math.abs(value ?? 0))
			)
		)
	);
	let marker = $derived(points.findIndex((point) => point.session === session));
	let labels = $derived(
		[...new Set([0, Math.floor(points.length / 2), points.length - 1])].filter(
			(index) => index >= 0
		)
	);
	let candles = $derived(
		points.map((point, index) => ({
			point,
			x: x(index),
			open: priceY(point.open),
			close: priceY(point.close),
			high: priceY(point.high),
			low: priceY(point.low)
		}))
	);

	function setFrame(frame: 'daily' | 'weekly') {
		timeframe = frame;
		selection = null;
	}
	function x(index: number) {
		return plotStart + (index + 0.5) * step;
	}
	function priceY(value: number) {
		return (
			priceBottom - ((value - spread.low) / (spread.high - spread.low)) * (priceBottom - plotTop)
		);
	}
	function rsiY(value: number) {
		return rsiBottom - (value / 100) * (rsiBottom - rsiTop);
	}
	function macdY(value: number) {
		return (macdTop + macdBottom) / 2 - (value / maxMacd) * ((macdBottom - macdTop) / 2);
	}

	function line(
		field: 'sma20' | 'sma50' | 'sma200' | 'rsi14' | 'macd' | 'macdSignal',
		ordinate: (value: number) => number
	) {
		let path = '';
		let starts = true;
		for (const [index, point] of points.entries()) {
			const value = point[field];
			if (value === null) {
				starts = true;
				continue;
			}
			path += (starts ? 'M' : 'L') + x(index) + ' ' + ordinate(value) + ' ';
			starts = false;
		}
		return path;
	}

	function inspect(event: PointerEvent & { currentTarget: SVGSVGElement }) {
		if (event.pointerType === 'touch') return;
		const rect = event.currentTarget.getBoundingClientRect();
		const offset = ((event.clientX - rect.left) * width) / rect.width;
		if (offset >= plotStart && offset <= plotEnd) {
			selection = Math.min(points.length - 1, Math.floor((offset - plotStart) / step));
		}
	}
</script>

<section class="panel">
	<div class="panel-head">
		<div>
			<h2>{t.priceHistory}</h2>
			<p class="small muted">{t.confirmed} · {currency}</p>
		</div>
		<div class="segment" role="group" aria-label={t.priceHistory}>
			<button aria-pressed={timeframe === 'daily'} onclick={() => setFrame('daily')}
				>{t.daily}</button
			>
			<button aria-pressed={timeframe === 'weekly'} onclick={() => setFrame('weekly')}
				>{t.weekly}</button
			>
		</div>
	</div>

	{#if tick}
		<div class="chart-body">
			<div class="readout numeric" aria-hidden="true">
				<b>{tick.session}</b>
				<span>O <b>{number(tick.open, locale, 2)}</b></span>
				<span>H <b>{number(tick.high, locale, 2)}</b></span>
				<span>L <b>{number(tick.low, locale, 2)}</b></span>
				<span>C <b>{number(tick.close, locale, 2)}</b></span>
			</div>
			<div class="legend small">
				{#each movingAverages as average (average.key)}
					<span class={average.line}
						>{average.label} <b class="numeric">{number(tick[average.key], locale, 2)}</b></span
					>
				{/each}
				{#if marker >= 0}<span class="signal-legend">{t.signalMarker}</span>{/if}
			</div>

			<div bind:clientWidth={chartWidth}>
				<svg
					class="chart"
					role="img"
					aria-label={timeframe === 'daily' ? t.dailyChart : t.weeklyChart}
					viewBox={'0 0 ' + width + ' ' + height}
					preserveAspectRatio="none"
					onpointermove={inspect}
				>
					{#each priceTicks as rate (rate)}
						{@const y = plotTop + rate * (priceBottom - plotTop)}
						<path class="grid-line" d={'M' + plotStart + ' ' + y + 'H' + plotEnd} />
						<text x={plotEnd + 9} y={y + 4} class="axis"
							>{number(spread.high - rate * (spread.high - spread.low), locale, 2)}</text
						>
					{/each}

					<path
						class="grid-line"
						d={'M' +
							plotStart +
							' ' +
							volumeBottom +
							'H' +
							plotEnd +
							' M' +
							plotStart +
							' ' +
							macdBottom +
							'H' +
							plotEnd}
					/>
					<path
						class="grid-line dashed"
						d={'M' +
							plotStart +
							' ' +
							rsiY(70) +
							'H' +
							plotEnd +
							' M' +
							plotStart +
							' ' +
							rsiY(30) +
							'H' +
							plotEnd +
							' M' +
							plotStart +
							' ' +
							macdY(0) +
							'H' +
							plotEnd}
					/>
					<text x={plotEnd + 9} y={volumeBottom - 20} class="axis">{t.volume}</text>
					<text x={plotEnd + 9} y={rsiY(70) + 3} class="axis">70</text>
					<text x={plotEnd + 9} y={rsiY(30) + 3} class="axis">30</text>
					<text x={plotEnd + 9} y={macdY(0) + 4} class="axis">0</text>
					<text x={plotStart + 4} y={rsiTop - 6} class="axis indicator"
						>{t.rsi} {number(tick.rsi14, locale, 1)}</text
					>
					<text x={plotStart + 4} y={macdTop - 5} class="axis indicator"
						>{t.macd} {number(tick.macd, locale, 2)}</text
					>

					{#if marker >= 0}
						<path class="signal-line" d={'M' + x(marker) + ' ' + plotTop + 'V' + macdBottom} />
					{/if}
					<path class="guide-line" d={'M' + x(selectedIndex) + ' ' + plotTop + 'V' + macdBottom} />

					{#each candles as candle (candle.point.session)}
						{@const volumeHeight = ((candle.point.volume ?? 0) * 36) / maxVolume}
						{@const histogram = candle.point.macdHistogram}
						{@const body = Math.max(2, step * 0.57)}
						{@const y = Math.min(candle.open, candle.close)}
						<g class={candle.point.close >= candle.point.open ? 'gain' : 'loss'}>
							<path class="wick" d={'M' + candle.x + ' ' + candle.high + 'V' + candle.low} />
							<rect
								x={candle.x - body / 2}
								{y}
								width={body}
								height={Math.max(1, Math.abs(candle.open - candle.close))}
								rx=".7"
							/>
							{#if volumeHeight}<rect
									class="volume"
									x={candle.x - body / 2}
									y={volumeBottom - volumeHeight}
									width={body}
									height={volumeHeight}
								/>{/if}
						</g>
						{#if histogram !== null}
							<rect
								class={['histogram', histogram >= 0 ? 'gain' : 'loss']}
								x={candle.x - body / 2}
								y={Math.min(macdY(histogram), macdY(0))}
								width={body}
								height={Math.abs(macdY(histogram) - macdY(0))}
							/>
						{/if}
					{/each}

					{#each movingAverages as average (average.key)}
						<path class={['series', average.line]} d={line(average.key, priceY)} />
					{/each}
					<path class="series sma50" d={line('rsi14', rsiY)} />
					<path class="series sma200" d={line('macd', macdY)} />
					<path class="series sma20" d={line('macdSignal', macdY)} />

					{#each labels as index (index)}
						<text
							x={x(index)}
							y={height - 7}
							text-anchor={index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}
							class="axis">{points[index]?.session}</text
						>
					{/each}
				</svg>
			</div>
			<label class="chart-control">
				<span>{t.chartSession}</span>
				<input
					type="range"
					min="0"
					max={points.length - 1}
					value={selectedIndex}
					aria-valuetext={tick.session +
						', ' +
						t.price +
						' ' +
						number(tick.close, locale, 2) +
						' ' +
						currency}
					oninput={(event) => {
						selection = Number(event.currentTarget.value);
					}}
				/>
			</label>
		</div>
	{:else}
		<p class="empty">{t.chartEmpty}</p>
	{/if}
</section>

<style>
	.chart-body {
		padding: 11px 13px 7px;
	}
	.readout,
	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		padding: 0 5px;
		color: var(--muted);
	}
	.readout {
		font-size: 11px;
	}
	.readout b {
		color: var(--text);
	}
	.legend {
		margin-top: 7px;
		font-size: 11px;
	}
	.legend span::before {
		content: '';
		display: inline-block;
		width: 10px;
		margin-right: 4px;
		border-top: 2px solid currentColor;
		vertical-align: middle;
	}
	.signal-legend {
		color: var(--brand);
	}
	.signal-legend::before {
		border-top-style: dashed !important;
	}
	.chart {
		display: block;
		width: 100%;
		height: 367px;
		overflow: hidden;
		margin-top: 4px;
	}
	.axis {
		fill: var(--muted);
		font: 11px var(--mono);
	}
	.indicator {
		font: 11px var(--font);
	}
	.grid-line {
		stroke: var(--border);
		stroke-width: 1;
		vector-effect: non-scaling-stroke;
	}
	.dashed,
	.signal-line {
		stroke-dasharray: 4 4;
	}
	.signal-line {
		stroke: var(--brand);
		opacity: 0.75;
		vector-effect: non-scaling-stroke;
	}
	.guide-line {
		stroke: var(--muted);
		opacity: 0.48;
		vector-effect: non-scaling-stroke;
	}
	.gain {
		color: var(--positive);
	}
	.loss {
		color: var(--negative);
	}
	.volume,
	.histogram {
		opacity: 0.34;
	}
	rect {
		fill: currentColor;
	}
	.wick,
	.series {
		fill: none;
		stroke: currentColor;
		vector-effect: non-scaling-stroke;
	}
	.series {
		stroke-width: 1.45;
	}
	.sma20 {
		color: var(--chart-a);
	}
	.sma50 {
		color: var(--chart-b);
	}
	.sma200 {
		color: var(--chart-c);
	}
	.chart-control {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 0 5px;
		color: var(--muted);
		font-size: 11px;
	}
	.chart-control input {
		min-height: 44px;
		width: 50%;
		accent-color: var(--brand);
	}
	@media (max-width: 767px) {
		.chart {
			height: 282px;
		}
		.axis {
			font-size: 13px;
		}
		.indicator {
			font-size: 13px;
		}
		.chart-body {
			padding-inline: 8px;
		}
	}
</style>
