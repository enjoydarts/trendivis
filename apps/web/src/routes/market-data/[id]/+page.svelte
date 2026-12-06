<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import { marketDataMessages, providerNames, type MarketImportProvider } from '../messages';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let ui = $derived(messages[locale]);
	let t = $derived(marketDataMessages[locale]);
	let instrument = $derived(data.instrument);
	let provider = $derived(
		providerNames[instrument.provider as MarketImportProvider] ?? instrument.provider
	);
</script>

<svelte:head><title>{instrument.symbol} · {t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data')}>
	<Icon name="back" size={15} />
	{t.title}
</a>

<div class="page-heading">
	<div>
		<h1>{instrument.symbol}</h1>
		<p>{instrumentName(instrument, locale)} · {ui[instrument.market]} · {instrument.currency}</p>
	</div>
</div>

<section class="panel market-metadata" aria-labelledby="market-data-source">
	<div class="panel-head">
		<h2 id="market-data-source">{t.detail}</h2>
	</div>
	<div class="panel-body">
		<dl class="metrics">
			<div>
				<dt>{t.dataSource}</dt>
				<dd>{provider}</dd>
			</div>
			<div>
				<dt>{t.tradingDates}</dt>
				<dd>
					<time datetime={data.firstSession}>{data.firstSession}</time>
					{#if data.firstSession !== data.lastSession}
						– <time datetime={data.lastSession}>{data.lastSession}</time>
					{/if}
				</dd>
			</div>
			<div>
				<dt>{t.bars}</dt>
				<dd>{number(data.sessions, locale)}</dd>
			</div>
			<div>
				<dt>{t.lastObserved} (UTC)</dt>
				<dd>
					<time datetime={data.lastObservedAt}>
						{localDateTime(data.lastObservedAt, 'UTC', locale)}
					</time>
				</dd>
			</div>
		</dl>
		{#if data.limited}
			<p class="limited muted small">{t.limited(number(data.daily.length, locale))}</p>
		{/if}
		{#if instrument.provider === 'eodhd'}
			<p class="limited muted small">{t.eodhdBasis}</p>
		{/if}
	</div>
</section>

<PriceChart
	daily={data.daily}
	session=""
	currency={instrument.currency}
	{locale}
	showIndicators={false}
/>

<style>
	.market-metadata {
		margin-block-end: 16px;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
		gap: 12px 16px;
		margin: 0;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 2px 0 0;
		font-weight: 650;
	}
	.limited {
		margin-block-start: 12px;
	}
</style>
