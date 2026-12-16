<script lang="ts">
	/* eslint-disable svelte/no-navigation-without-resolve -- The static route path is resolved before its dynamic search query is appended. */
	import { resolve } from '$app/paths';
	import type { InsightsMarketChoice } from './types.ts';

	type Props = {
		value: InsightsMarketChoice;
		path: '/today' | '/discover' | '/saved' | '/markets';
		ariaLabel?: string;
		query?: (market: InsightsMarketChoice) => string;
		onNavigate?: (event: MouseEvent, market: InsightsMarketChoice) => void;
	};
	let {
		value,
		path,
		ariaLabel = '市場を選択',
		query = (market: InsightsMarketChoice) => `market=${market}`,
		onNavigate
	}: Props = $props();
	const markets: { value: InsightsMarketChoice; label: string }[] = [
		{ value: 'ALL', label: '日米両方' },
		{ value: 'JP', label: '日本' },
		{ value: 'US', label: '米国' }
	];
	const choices = $derived(path === '/markets' ? markets.slice(1) : markets);
</script>

<nav class="segment market-tabs" class:two-markets={path === '/markets'} aria-label={ariaLabel}>
	{#each choices as market (market.value)}
		<a
			href={`${resolve(path)}?${query(market.value)}`}
			aria-current={value === market.value ? 'page' : undefined}
			onclick={(event) => onNavigate?.(event, market.value)}>{market.label}</a
		>
	{/each}
</nav>

<style>
	.market-tabs {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		width: fit-content;
	}
	.market-tabs.two-markets {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
	@media (max-width: 767px) {
		.market-tabs {
			width: 100%;
		}
		a {
			padding-inline: 4px;
		}
	}
</style>
