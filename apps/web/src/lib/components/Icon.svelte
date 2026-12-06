<script lang="ts">
	let { name, size = 18 }: { name: string; size?: number } = $props();
	const paths: Record<string, string> = {
		grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
		pulse: 'M2 12h5l3-7 4 14 3-7h5',
		refresh: 'M20 7v5h-5M4 17v-5h5M5.4 9a7 7 0 0 1 11.8-3L20 9M4 15l2.8 3A7 7 0 0 0 18.6 15',
		menu: 'M4 6h16M4 12h16M4 18h16',
		close: 'm6 6 12 12M18 6 6 18',
		arrow: 'M4 12h15m-6-6 6 6-6 6',
		back: 'M20 12H5m6-6-6 6 6 6',
		up: 'm7 13 5-5 5 5M12 8v10',
		down: 'm7 11 5 5 5-5M12 16V6',
		calendar: 'M4 6h16v15H4zM8 3v6m8-6v6M4 11h16',
		sun: 'M12 3v2m0 14v2m9-9h-2M5 12H3m15.4-6.4L17 7M7 17l-1.4 1.4m12.8 0L17 17M7 7 5.6 5.6M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
		moon: 'M20.9 14.2A9 9 0 0 1 9.8 3.1a9 9 0 1 0 11.1 11.1Z',
		lab: 'M9 3h6m-5 0v7l-5 8a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-8V3M7 15h10',
		check: 'm5 12 4 4L19 6',
		lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2',
		plug: 'M8 3v6m8-6v6M6 9h12v2a6 6 0 0 1-12 0zm6 8v4',
		circle: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
		filter: 'M4 7h16M7 12h10m-7 5h4'
	};
</script>

<svg
	width={size}
	height={size}
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width="1.65"
	stroke-linecap="round"
	stroke-linejoin="round"
	aria-hidden="true"
>
	<path d={paths[name]} />
</svg>
