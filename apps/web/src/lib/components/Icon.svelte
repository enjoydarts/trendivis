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
		filter: 'M4 7h16M7 12h10m-7 5h4',
		search: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2.3 5.7L22 22',
		compass: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM16 8l-2.5 5.5L8 16l2.5-5.5Z',
		bookmark: 'M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z',
		more: 'M5 12h.01M12 12h.01M19 12h.01',
		trend: 'M3 3v17h18M6 15l5-5 3 3 7-8m-5 0h5v5',
		database:
			'M20 5c0 1.7-3.6 3-8 3S4 6.7 4 5s3.6-3 8-3 8 1.3 8 3Zm0 0v14c0 1.7-3.6 3-8 3s-8-1.3-8-3V5m16 7c0 1.7-3.6 3-8 3s-8-1.3-8-3',
		settings:
			'm10 2-.6 3-2 .9-2.6-1.7-2.5 2.5L4 9.3l-.9 2.1L1 12l.6 3 2.7.6.9 2.1-1.4 2.4 2.5 2 2.5-1.4 2.1.9.6 2.4 3.4-.5.5-2.7 2-.9 2.6 1.5 2.2-2.5-1.5-2.5.8-2.1 2.4-.5-.5-3.4-2.7-.5-.9-2.1 1.5-2.5-2.5-2.2L16 6l-2.2-.9L13 2Zm5 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
		exchange: 'M3 8h17m-4-4 4 4m1 8H4m4 4-4-4',
		clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2',
		wallet: 'M3 6V4l15-2v4m-15 0h17v14H3Zm17 5h-6v5h6m-3-2.5h.01',
		coins:
			'M14 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0Zm2 4a5 5 0 1 1-5 6m-2-13v6M7.5 6h2a1 1 0 0 1 0 2h-2',
		sprout: 'M12 21v-8m0 0C5 14 2 10 3 5c6 0 9 3 9 8Zm0 0c0-7 3-10 10-10 0 6-3 10-10 10ZM5 21h14',
		shield: 'm12 2 8 4v6c0 4-3 7-8 10-5-3-8-6-8-10V6Zm-4 10 3 3 5-6',
		bars: 'M4 20h16M6 16v-3m6 3V5m6 11V9'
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
