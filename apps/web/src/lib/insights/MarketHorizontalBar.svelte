<script lang="ts">
	import { BarController, BarElement, CategoryScale, Chart, LinearScale } from 'chart.js';

	Chart.register(BarController, BarElement, CategoryScale, LinearScale);
	let {
		mode,
		values,
		limit,
		theme
	}: {
		mode: 'change' | 'breadth';
		values: { value: number; tone: 'up' | 'flat' | 'down' }[];
		limit: number;
		theme: 'light' | 'dark';
	} = $props();
	let canvas: HTMLCanvasElement | undefined = $state();

	$effect(() => {
		if (!canvas) return;
		const style = getComputedStyle(canvas);
		const dark = theme === 'dark';
		const fallback = {
			up: dark ? '#40ae92' : '#1c9e7c',
			down: dark ? '#d68170' : '#ed9179',
			flat: dark ? '#728c8b' : '#aabfbd'
		};
		const zeroLine = style.getPropertyValue('--border').trim() || (dark ? '#445363' : '#dce3e8');
		const stacked = mode === 'breadth';
		const chart = new Chart(canvas, {
			type: 'bar',
			data: {
				labels: [''],
				datasets: values
					.filter(({ value }) => value !== 0)
					.map(({ value, tone }) => ({
						data: [value],
						backgroundColor: style.getPropertyValue(`--research-${tone}`).trim() || fallback[tone],
						borderRadius: stacked ? 0 : 5,
						borderSkipped: false,
						maxBarThickness: 9
					}))
			},
			options: {
				indexAxis: 'y',
				responsive: true,
				maintainAspectRatio: false,
				animation: false,
				events: [],
				scales: {
					x: {
						min: stacked ? 0 : -limit,
						max: limit,
						stacked,
						border: { display: false },
						grid: {
							display: !stacked,
							drawTicks: false,
							color: ({ tick }) => (tick.value === 0 ? zeroLine : 'transparent')
						},
						ticks: { display: false, count: 3 }
					},
					y: { display: false, stacked }
				}
			}
		});
		return () => chart.destroy();
	});
</script>

<span class="plot" class:breadth={mode === 'breadth'} aria-hidden="true"
	><canvas bind:this={canvas}></canvas></span
>

<style>
	.plot {
		position: relative;
		display: block;
		min-width: 0;
		width: 100%;
		height: 20px;
	}
	canvas {
		display: block;
		max-width: 100%;
		max-height: 100%;
	}
	.breadth {
		margin-top: 13px;
		height: 9px;
		border-radius: 999px;
		overflow: hidden;
	}
</style>
