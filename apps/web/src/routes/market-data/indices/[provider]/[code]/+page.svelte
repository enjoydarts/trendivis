<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, number } from '$lib/ui';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let ja = $derived(locale === 'ja');
	let first = $derived(data.daily[0]!);
	let last = $derived(data.daily.at(-1)!);
	let providerName = $derived(data.provider === 'jquants' ? 'J-Quants' : 'EODHD');
	let backQuery = $derived.by(() => {
		const params = new URLSearchParams({ q: data.code });
		if (data.date) params.set('date', data.date);
		return params.toString();
	});
</script>

<svelte:head
	><title>{data.symbol} · {ja ? '指数チャート' : 'Index chart'} · Trendivis</title></svelte:head
>

<a class="text-link breadcrumb" href={resolve(`/market-data/indices?${backQuery}`)}>
	<Icon name="back" size={15} />{ja ? '指数一覧に戻る' : 'Back to indices'}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{data.symbol}</h1>
		<p>{data.name} · {ja ? '指数' : 'Index'} · {ja ? 'ポイント' : 'points'}</p>
	</div>
</div>

<section class="panel market-metadata" aria-labelledby="index-chart-metadata">
	<div class="panel-head">
		<h2 id="index-chart-metadata" class="research-section-title">
			{ja ? '保存済みデータ' : 'Saved data'}
		</h2>
	</div>
	<div class="panel-body">
		<dl class="metrics">
			<div>
				<dt>{ja ? 'データソース' : 'Source'}</dt>
				<dd>{providerName}</dd>
			</div>
			<div>
				<dt>{ja ? '取引日' : 'Trading dates'}</dt>
				<dd>
					<time datetime={first.session}>{first.session}</time>
					{#if first.session !== last.session}
						– <time datetime={last.session}>{last.session}</time>
					{/if}
				</dd>
			</div>
			<div>
				<dt>{ja ? '日足データ数' : 'Daily bars'}</dt>
				<dd>{number(data.daily.length, locale)}</dd>
			</div>
			<div>
				<dt>{ja ? '最終観測時刻 (UTC)' : 'Latest observation (UTC)'}</dt>
				<dd>
					<time datetime={data.lastObservedAt}>
						{localDateTime(data.lastObservedAt, 'UTC', locale)}
					</time>
				</dd>
			</div>
		</dl>
	</div>
</section>

<PriceChart
	daily={data.daily}
	weekly={data.weekly}
	monthly={data.monthly}
	session=""
	currency={ja ? 'ポイント' : 'Index points'}
	{locale}
	showIndicators={false}
	showVolume={false}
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
</style>
