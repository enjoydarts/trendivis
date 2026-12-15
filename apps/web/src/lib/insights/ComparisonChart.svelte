<script lang="ts">
	import { ColorType, LineSeries, createChart } from 'lightweight-charts';
	const {
		series
	}: {
		series: readonly {
			label: string;
			points: readonly { session: string; value: number | null }[];
		}[];
	} = $props();
	const colors = ['#1c9a68', '#477ae7', '#b06bea', '#ca762a'];
	let host: HTMLDivElement;
	$effect(() => {
		const chart = createChart(host, {
			autoSize: true,
			layout: {
				attributionLogo: false,
				background: { type: ColorType.Solid, color: 'transparent' },
				textColor: getComputedStyle(host).getPropertyValue('--muted').trim()
			},
			timeScale: { timeVisible: false },
			handleScroll: { mouseWheel: false, vertTouchDrag: false },
			handleScale: { mouseWheel: false }
		});
		series.forEach((item, index) => {
			const line = chart.addSeries(LineSeries, {
				color: colors[index],
				lineWidth: 2,
				lineStyle: index
			});
			line.setData(
				item.points.map(({ session, value }) =>
					value === null ? { time: session } : { time: session, value }
				)
			);
		});
		chart.timeScale().fitContent();
		return () => chart.remove();
	});
</script>

<div role="img" aria-label="共通の開始日を100とした株価の比較">
	<div class="plot" bind:this={host}></div>
	<ul>
		{#each series as item, index (item.label)}<li>
				<span style:color={colors[index]} aria-hidden="true">{index + 1}.</span>
				{item.label}
			</li>{/each}
	</ul>
</div>

<style>
	.plot {
		height: 330px;
	}
	ul {
		display: flex;
		gap: 16px;
		flex-wrap: wrap;
		list-style: none;
		padding: 8px 0;
	}
</style>
