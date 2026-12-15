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

<nav class="market-tabs" class:two-markets={path === '/markets'} aria-label={ariaLabel}>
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
		gap: 3px;
		width: fit-content;
		max-width: 100%;
		padding: 4px;
		border-radius: 13px;
		background: var(--research-tabs, var(--panel-raised));
	}
	.market-tabs.two-markets {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
	a {
		display: grid;
		place-items: center;
		min-height: 44px;
		padding-inline: 12px;
		border-radius: 10px;
		color: var(--muted);
		white-space: nowrap;
		font-weight: 630;
	}
	a:hover {
		color: var(--text);
	}
	a[aria-current='page'] {
		color: var(--selected-text);
		background: var(--surface);
		box-shadow: var(--research-shadow);
		font-weight: 760;
	}
	@media (max-width: 767px) {
		.market-tabs {
			width: 100%;
		}
		a {
			min-height: 44px;
			padding-inline: 4px;
		}
	}
</style>
