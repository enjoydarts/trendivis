<script lang="ts">
	import { page } from '$app/state';
	import type { InsightsMarket } from '@trendivis/contracts';
	import { logoDevImageUrl } from './company-logo.ts';

	type Props = {
		market: InsightsMarket;
		ticker: string;
		name: string;
		domain?: string | null;
		size?: number;
	};
	let { market, ticker, name, domain, size = 44 }: Props = $props();
	let failedUrl = $state('');
	const token = $derived(page.data.logoDevPublishableKey ?? '');
	const src = $derived(logoDevImageUrl({ market, ticker, domain, token, size }) ?? '');
	const monogram = $derived(Array.from(name.trim()).slice(0, 2).join('') || ticker.slice(0, 2));
</script>

<span
	class="company-logo"
	class:jp={market === 'JP'}
	class:us={market === 'US'}
	style={`--logo-size:${size}px`}
	aria-hidden="true"
>
	{#if src && failedUrl !== src}
		<img
			{src}
			alt=""
			loading="lazy"
			decoding="async"
			referrerpolicy="no-referrer"
			onerror={() => (failedUrl = src)}
		/>
	{:else}
		<span>{monogram}</span>
	{/if}
</span>

<style>
	.company-logo {
		display: inline-grid;
		width: var(--logo-size);
		height: var(--logo-size);
		flex: 0 0 var(--logo-size);
		place-items: center;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, currentColor 10%, transparent);
		border-radius: 14px;
		background: var(--surface, #fff);
		color: var(--brand, #3d736e);
		font-size: calc(var(--logo-size) * 0.38);
		font-weight: 750;
		line-height: 1;
		letter-spacing: -0.04em;
	}
	.company-logo.jp {
		color: var(--research-jp, #3185b8);
	}
	.company-logo.us {
		color: var(--research-us, #7562ad);
	}
	.company-logo img {
		width: 100%;
		height: 100%;
		object-fit: contain;
		padding: 5px;
	}
</style>
