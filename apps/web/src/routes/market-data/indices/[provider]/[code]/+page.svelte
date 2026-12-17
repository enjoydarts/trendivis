<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import type { PriceChartPoint } from '$lib/components/price-chart.ts';
	import { localDateTime, number } from '$lib/ui';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let ja = $derived(locale === 'ja');
	type HistorySeries = {
		daily: PriceChartPoint[];
		weekly: PriceChartPoint[];
		monthly: PriceChartPoint[];
		lastObservedAt: string;
	};
	let history = $state<{
		key: string;
		status: 'loading' | 'loaded' | 'error';
		series?: HistorySeries;
	}>();
	let retryCount = $state(0);
	let historyKey = $derived(`${data.provider}/${data.code}?date=${data.date}#${retryCount}`);
	let chartData = $derived(
		history?.key === historyKey && history.status === 'loaded' && history.series
			? history.series
			: {
					daily: data.daily,
					weekly: data.weekly,
					monthly: data.monthly,
					lastObservedAt: data.lastObservedAt
				}
	);
	let historyStatus = $derived(
		data.historyPending ? (history?.key === historyKey ? history.status : 'loading') : null
	);
	let first = $derived(chartData.daily[0]!);
	let last = $derived(chartData.daily.at(-1)!);
	let providerName = $derived(data.provider === 'jquants' ? 'J-Quants' : 'EODHD');
	let backQuery = $derived.by(() => {
		const params = new URLSearchParams({ q: data.code });
		if (data.date) params.set('date', data.date);
		return params.toString();
	});

	$effect(() => {
		const pending = data.historyPending;
		const provider = data.provider;
		const code = data.code;
		const date = data.date;
		const attempt = retryCount;
		if (!pending) return;

		const key = `${provider}/${code}?date=${date}#${attempt}`;
		const controller = new AbortController();
		history = { key, status: 'loading' };
		void (async () => {
			try {
				const path = resolve('/market-data/indices/[provider]/[code]/history', {
					provider,
					code
				});
				const query = date ? `?${new URLSearchParams({ date })}` : '';
				const response = await fetch(`${path}${query}`, { signal: controller.signal });
				if (!response.ok) throw new Error('Index history request failed');
				const series = (await response.json()) as HistorySeries;
				if (
					!Array.isArray(series.daily) ||
					series.daily.length === 0 ||
					!Array.isArray(series.weekly) ||
					!Array.isArray(series.monthly) ||
					typeof series.lastObservedAt !== 'string' ||
					!Number.isFinite(Date.parse(series.lastObservedAt))
				) {
					throw new Error('Invalid index history response');
				}
				if (!controller.signal.aborted) history = { key, status: 'loaded', series };
			} catch {
				if (!controller.signal.aborted) history = { key, status: 'error' };
			}
		})();
		return () => controller.abort();
	});

	function retryHistory() {
		retryCount += 1;
	}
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
				<dd>{number(chartData.daily.length, locale)}</dd>
			</div>
			<div>
				<dt>{ja ? '最終観測時刻 (UTC)' : 'Latest observation (UTC)'}</dt>
				<dd>
					<time datetime={chartData.lastObservedAt}>
						{localDateTime(chartData.lastObservedAt, 'UTC', locale)}
					</time>
				</dd>
			</div>
		</dl>
	</div>
</section>

{#if historyStatus}
	<p class="history-status" role="status" aria-live="polite">
		{#if historyStatus === 'loading'}
			{ja ? '過去1年分の履歴を読み込み中…' : 'Loading the past year of history…'}
		{:else if historyStatus === 'error'}
			<span
				>{ja
					? '過去1年分の履歴を読み込めませんでした。'
					: 'Could not load the past year of history.'}</span
			>
			<button class="text-link retry" type="button" onclick={retryHistory}
				>{ja ? '再試行' : 'Retry'}</button
			>
		{:else}
			{ja ? '過去1年分の履歴を表示中' : 'Showing the past year of history'}
		{/if}
	</p>
{/if}

<PriceChart
	daily={chartData.daily}
	weekly={chartData.weekly}
	monthly={chartData.monthly}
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
	.history-status {
		min-height: 24px;
		margin: 0 0 10px;
		color: var(--muted);
		font-size: 13px;
	}
	.retry {
		margin-inline-start: 10px;
		border: 0;
		padding: 0;
		background: transparent;
		font: inherit;
		cursor: pointer;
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
