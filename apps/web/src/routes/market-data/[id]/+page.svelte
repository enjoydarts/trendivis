<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import { marketDataMessages, providerNames, type MarketImportProvider } from '../messages';
	import SplitHistoryForm from './SplitHistoryForm.svelte';
	import { privateAnalysisMessages } from './analysis/messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let ui = $derived(messages[locale]);
	let t = $derived(marketDataMessages[locale]);
	let instrument = $derived(data.instrument);
	let preparation = $derived(data.preparation);
	let isIndex = $derived(instrument.asset === 'index');
	let nativeSox = $derived(instrument.id === 'eodhd:INDX:SOX');
	let indexBackQuery = $derived.by(() => {
		const params = new URLSearchParams({ q: instrument.symbol });
		if (data.indexDate) params.set('date', data.indexDate);
		return params.toString();
	});
	let showVolume = $derived(!isIndex || data.daily.some(({ volume }) => volume !== null));
	let provider = $derived(
		providerNames[instrument.provider as MarketImportProvider] ?? instrument.provider
	);
</script>

<svelte:head><title>{instrument.symbol} · {t.title} · Trendivis</title></svelte:head>

<a
	class="text-link breadcrumb"
	href={resolve(nativeSox ? `/market-data/indices?${indexBackQuery}` : '/market-data')}
>
	<Icon name="back" size={15} />
	{nativeSox ? (locale === 'ja' ? '指数一覧に戻る' : 'Back to indices') : t.title}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{instrument.symbol}</h1>
		<p>
			{instrumentName(instrument, locale)} · {ui[instrument.market]} ·
			{isIndex ? `${t.indexLabel} · ` : ''}{instrument.currency}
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
		{#if instrument.provider === 'eodhd' && !isIndex}
			<p class="limited muted small">{t.eodhdBasis}</p>
		{/if}
	</div>
</section>

<PriceChart
	daily={data.daily}
	weekly={data.weekly}
	monthly={data.monthly}
	session=""
	currency={isIndex ? t.indexPoints : instrument.currency}
	{locale}
	showIndicators={false}
	{showVolume}
/>

<section class="panel analysis-input" aria-labelledby="market-analysis-input">
	<div class="panel-head">
		<h2 id="market-analysis-input" class="research-section-title">{t.analysisInputs}</h2>
	</div>
	<div class="panel-body">
		<p class="small muted">
			{t.analysisSession}
			<time datetime={preparation.session}>{preparation.session}</time>
		</p>
		<p>{t.preparation[preparation.state]}</p>
		{#if preparation.state === 'confirmed_history_short'}
			<p class="small muted">
				{t.confirmedProgress(
					number(preparation.confirmedSessions, locale),
					number(preparation.requiredSessions, locale)
				)}
			</p>
		{/if}
		{#if form?.compactError}
			<p class="negative" role="alert">{t.compactionErrors[form.compactError]}</p>
		{:else if form?.compaction}
			<p role="status">{form.compaction.month} · {t.compactionStatuses[form.compaction.result]}</p>
		{/if}
		{#if data.historyMonths.length}
			<form method="post" action="?/compact" class="history-compact">
				<label>
					{t.compactionMonth}
					<select name="month" required>
						{#each data.historyMonths as month (month)}<option value={month}>{month}</option>{/each}
					</select>
				</label>
				<button class="button" type="submit">{t.compactHistory}</button>
			</form>
		{/if}
		{#if preparation.state === 'bars_ready' || preparation.state === 'benchmark_ready'}
			<a
				class="text-link"
				download
				href={resolve(
					`/market-data/[id]/analysis-input?${new URLSearchParams({ session: preparation.session })}`,
					{ id: instrument.id }
				)}
			>
				{t.downloadAnalysisInput}
			</a>
		{/if}
		{#if data.supportsPrivateAnalysis && (preparation.state === 'bars_ready' || (instrument.market === 'US' && preparation.state === 'adjustment_unverified'))}
			<a
				class="text-link"
				href={resolve(
					`/market-data/[id]/analysis?${new URLSearchParams({ session: preparation.session })}`,
					{ id: instrument.id }
				)}
			>
				{privateAnalysisMessages[locale].title}
			</a>
		{/if}
	</div>
</section>

{#if instrument.provider === 'eodhd' && (instrument.asset === 'stock' || instrument.asset === 'etf')}
	{#key instrument.id}
		<SplitHistoryForm
			instrumentId={instrument.id}
			firstSession={data.splitWindow?.from ?? data.firstSession}
			lastSession={data.splitWindow?.to ?? data.lastSession}
			latest={data.splitHistory}
			{locale}
		/>
	{/key}
{/if}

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
	.analysis-input {
		margin-block-start: 16px;
	}
	.analysis-input .panel-body {
		display: grid;
		gap: 6px;
		justify-items: start;
	}
	.history-compact {
		display: flex;
		align-items: end;
		flex-wrap: wrap;
		gap: 8px;
	}
	.history-compact label {
		display: grid;
		gap: 4px;
	}
	.history-compact select {
		min-height: 38px;
		padding: 4px 8px;
		color: var(--text);
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 6px;
	}
</style>
