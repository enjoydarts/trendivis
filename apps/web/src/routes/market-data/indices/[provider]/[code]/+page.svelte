<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, number } from '$lib/ui';
	import { marketDataMessages, providerNames } from '../../../messages';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(marketDataMessages[locale]);
	let first = $derived(data.daily[0]!);
	let last = $derived(data.daily.at(-1)!);
	let provider = $derived(providerNames[data.provider]);
	let backQuery = $derived.by(() => {
		const params = new URLSearchParams({ q: data.code });
		if (data.date) params.set('date', data.date);
		return params.toString();
	});
</script>

<svelte:head><title>{data.symbol} · {t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve(`/market-data/indices?${backQuery}`)}>
	<Icon name="back" size={15} />{locale === 'ja' ? '指数一覧に戻る' : 'Back to indices'}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{data.symbol}</h1>
		<p>
			{data.name} · {t.indexLabel} · {t.indexPoints}
		</p>
	</div>
</div>

<section class="panel market-metadata" aria-labelledby="market-data-source">
	<div class="panel-head">
		<h2 id="market-data-source" class="research-section-title">{t.detail}</h2>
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
					<time datetime={first.session}>{first.session}</time>
					{#if first.session !== last.session}
						– <time datetime={last.session}>{last.session}</time>
					{/if}
				</dd>
			</div>
			<div>
				<dt>{t.bars}</dt>
				<dd>{number(data.daily.length, locale)}</dd>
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
	</div>
</section>

{#if data.historyPending}
	<p class="history-status" role="status">
		{locale === 'ja'
			? '履歴を準備中です。直近のデータを表示しています。'
			: 'Preparing history. Showing the latest available data.'}
	</p>
{/if}

<PriceChart
	daily={data.daily}
	weekly={data.weekly}
	monthly={data.monthly}
	session=""
	currency={t.indexPoints}
	{locale}
	showIndicators={false}
	showVolume={false}
/>

<style>
	.market-metadata {
		margin-block-end: 16px;
	}
	.history-status {
		margin: 0 0 10px;
		color: var(--muted);
		font-size: 13px;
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
</style>
