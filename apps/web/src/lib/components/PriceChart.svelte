<script lang="ts">
	import type { ChartPoint } from '@trendivis/contracts';
	import { messages, number, type Locale } from '$lib/ui';
	import { createPriceChart, priceChartPaneWeights, timeAxisHeight } from './price-chart';

	let {
		daily,
		weekly,
		monthly,
		session,
		currency,
		locale,
		showIndicators = true,
		showVolume = true
	}: {
		daily: ChartPoint[];
		weekly?: ChartPoint[];
		monthly?: ChartPoint[];
		session: string;
		currency: string;
		locale: Locale;
		showIndicators?: boolean;
		showVolume?: boolean;
	} = $props();

	const labels = {
		en: {
			open: 'Open',
			high: 'High',
			low: 'Low',
			macdSignal: 'Signal line',
			histogram: 'MACD histogram'
		},
		ja: {
			open: '始値',
			high: '高値',
			low: '安値',
			macdSignal: 'シグナル線',
			histogram: 'MACD ヒストグラム'
		}
	};
	const averages = [
		{ key: 'sma20', label: 'SMA 20', color: 'a' },
		{ key: 'sma50', label: 'SMA 50', color: 'b' },
		{ key: 'sma200', label: 'SMA 200', color: 'c' }
	] as const;

	type Timeframe = 'daily' | 'weekly' | 'monthly';
	let timeframe = $state<Timeframe>('daily');
	let selection = $state.raw<{ points: ChartPoint[]; index: number }>();
	let controller: ReturnType<typeof createPriceChart> | undefined;
	let t = $derived(messages[locale]);
	let chartLabels = $derived(labels[locale]);
	let series = $derived({ daily, weekly, monthly });
	let activeTimeframe = $derived(series[timeframe]?.length ? timeframe : 'daily');
	let points = $derived(series[activeTimeframe] ?? daily);
	let weights = $derived(priceChartPaneWeights(showIndicators, showVolume));
	let selectedIndex = $derived(selection?.points === points ? selection.index : points.length - 1);
	let bar = $derived(points[selectedIndex]);
	let signalDate = $derived(points.find((point) => point.session === session)?.session);

	function setFrame(frame: Timeframe) {
		if (frame === timeframe) return;
		timeframe = frame;
		selection = undefined;
	}

	function attachChart(host: HTMLElement) {
		const instance = createPriceChart(
			host,
			(index) => {
				selection = { points, index };
			},
			showIndicators,
			showVolume
		);
		controller = instance;
		$effect(() => instance.setData(points, signalDate, locale));
		return () => {
			instance.destroy();
			controller = undefined;
		};
	}
</script>

<section class="panel price-chart">
	<div class="panel-head">
		<div>
			<h2>{t.priceHistory}</h2>
			<p class="small muted">{showIndicators ? t.confirmed : t[activeTimeframe]} · {currency}</p>
		</div>
		{#if weekly?.length || monthly?.length}
			<div class="segment" role="group" aria-label={t.priceHistory}>
				<button aria-pressed={activeTimeframe === 'daily'} onclick={() => setFrame('daily')}
					>{t.daily}</button
				>
				{#if weekly?.length}
					<button aria-pressed={activeTimeframe === 'weekly'} onclick={() => setFrame('weekly')}
						>{t.weekly}</button
					>
				{/if}
				{#if monthly?.length}
					<button aria-pressed={activeTimeframe === 'monthly'} onclick={() => setFrame('monthly')}
						>{t.monthly}</button
					>
				{/if}
			</div>
		{/if}
	</div>

	{#if bar}
		<div class="chart-readout">
			<time class="numeric" datetime={bar.session}>{bar.session}</time>
			<dl class="values">
				<div>
					<dt>{chartLabels.open}</dt>
					<dd>{number(bar.open, locale, 2)}</dd>
				</div>
				<div>
					<dt>{chartLabels.high}</dt>
					<dd>{number(bar.high, locale, 2)}</dd>
				</div>
				<div>
					<dt>{chartLabels.low}</dt>
					<dd>{number(bar.low, locale, 2)}</dd>
				</div>
				<div>
					<dt>{t.price}</dt>
					<dd>{number(bar.close, locale, 2)}</dd>
				</div>
			</dl>
			{#if showIndicators}
				<dl class="values moving-averages">
					{#each averages as average (average.key)}
						<div class={average.color}>
							<dt class="swatch">{average.label}</dt>
							<dd>{number(bar[average.key], locale, 2)}</dd>
						</div>
					{/each}
					{#if signalDate}
						<div class="signal">
							<dt class="dot">{t.signalMarker}</dt>
							<dd><time class="numeric" datetime={signalDate}>{signalDate}</time></dd>
						</div>
					{/if}
				</dl>
			{/if}
		</div>

		<div class="plots">
			<div
				class="chart"
				role="img"
				aria-label={t[`${activeTimeframe}Chart`]}
				{@attach attachChart}
			></div>
			<div
				class="pane-readouts"
				style:grid-template-rows={weights.map((weight) => weight + 'fr').join(' ')}
				style:bottom={timeAxisHeight + 'px'}
			>
				{#if showVolume}
					<dl class="values" style:grid-row={2}>
						<div>
							<dt>{t.volume}</dt>
							<dd>{number(bar.volume, locale)}</dd>
						</div>
					</dl>
				{/if}
				{#if showIndicators}
					<dl class="values" style:grid-row={showVolume ? 3 : 2}>
						<div class="b">
							<dt class="swatch">{t.rsi}</dt>
							<dd>{number(bar.rsi14, locale, 1)}</dd>
						</div>
					</dl>
					<dl class="values" style:grid-row={showVolume ? 4 : 3}>
						<div class="c">
							<dt class="swatch">{t.macd}</dt>
							<dd>{number(bar.macd, locale, 2)}</dd>
						</div>
						<div class="a">
							<dt class="swatch">{chartLabels.macdSignal}</dt>
							<dd>{number(bar.macdSignal, locale, 2)}</dd>
						</div>
						<div>
							<dt class="blocks">{chartLabels.histogram}</dt>
							<dd>{number(bar.macdHistogram, locale, 2)}</dd>
						</div>
					</dl>
				{/if}
			</div>
		</div>

		<footer class="chart-foot">
			<label class="chart-control">
				<span>{t.chartSession}</span>
				<input
					type="range"
					min="0"
					max={Math.max(0, points.length - 1)}
					value={selectedIndex}
					aria-valuetext={bar.session +
						', ' +
						t.price +
						' ' +
						number(bar.close, locale, 2) +
						' ' +
						currency}
					oninput={(event) => {
						const index = Number(event.currentTarget.value);
						selection = { points, index };
						controller?.select(index);
					}}
				/>
			</label>
			<small class="credit">
				<a href="https://www.tradingview.com/">TradingView Lightweight Charts™</a><span
					>Copyright (с) 2025 TradingView, Inc.</span
				>
			</small>
		</footer>
	{:else}
		<p class="empty">{t.chartEmpty}</p>
	{/if}
</section>

<style>
	.price-chart {
		margin-bottom: 16px;
	}
	.chart-readout {
		display: grid;
		gap: 8px;
		padding: 12px 18px;
		font-size: 13px;
		border-bottom: 1px solid var(--border);
	}
	.chart-readout > time {
		font-weight: 700;
	}
	.values {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 15px;
		margin: 0;
		font-size: 12px;
		line-height: 1.45;
	}
	.values div {
		display: inline-flex;
		align-items: baseline;
		gap: 5px;
		white-space: nowrap;
	}
	.values dt {
		color: var(--muted);
	}
	.values dd {
		margin: 0;
		color: var(--text);
		font-family: var(--mono);
		font-weight: 650;
	}
	.moving-averages {
		padding-top: 2px;
	}
	.a {
		--swatch: var(--chart-a);
	}
	.b {
		--swatch: var(--chart-b);
	}
	.c {
		--swatch: var(--chart-c);
	}
	.swatch::before,
	.dot::before,
	.blocks::before {
		content: '';
		display: inline-block;
		width: 11px;
		height: 2px;
		margin-inline-end: 5px;
		vertical-align: middle;
		background: var(--swatch);
	}
	.dot::before {
		width: 7px;
		height: 7px;
		border-radius: 100%;
		background: var(--brand);
	}
	.blocks::before {
		height: 6px;
		background: linear-gradient(
			90deg,
			var(--positive) 0 42%,
			transparent 42% 58%,
			var(--negative) 58%
		);
	}
	.plots {
		position: relative;
	}
	.chart {
		position: relative;
		isolation: isolate;
		height: clamp(540px, 62vh, 630px);
		width: 100%;
		min-width: 0;
		overflow: hidden;
	}
	.pane-readouts {
		position: absolute;
		z-index: 1;
		inset: 0 69px 30px 0;
		display: grid;
		pointer-events: none;
	}
	.pane-readouts .values {
		justify-self: start;
		align-self: start;
		margin: 5px 0 0 12px;
		padding: 2px 6px;
		border-radius: 4px;
		background: var(--surface);
	}
	.chart-foot {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0 20px;
		padding: 0 18px 8px;
		border-top: 1px solid var(--border);
	}
	.chart-control {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 12px;
		color: var(--muted);
		font-size: 12px;
	}
	.chart-control input {
		inline-size: clamp(100px, 15vw, 225px);
		min-block-size: 44px;
		margin: 0;
		accent-color: var(--brand);
	}
	.credit {
		display: flex;
		flex-wrap: wrap;
		gap: 0 8px;
		padding-block: 3px;
		color: var(--muted);
		font-size: 11px;
	}
	.credit a {
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	@media (max-width: 767px) {
		.chart-readout,
		.chart-foot {
			padding-inline: 12px;
		}
		.chart {
			height: 556px;
		}
		.pane-readouts .values {
			gap: 1px 9px;
			margin-inline-start: 6px;
		}
	}
</style>
