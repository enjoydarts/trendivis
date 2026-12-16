<script lang="ts">
	import { resolve } from '$app/paths';
	import type { ChartPoint } from '@trendivis/contracts';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, number } from '$lib/ui';
	import { marketDataMessages } from '../../messages';
	import CsvDatasetDetails from '../CsvDatasetDetails.svelte';
	import { csvMessages } from '../messages';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(csvMessages[locale]);
	let market = $derived(marketDataMessages[locale]);
	let history = $derived(data.history);
	let instrument = $derived(history.instrument);
	let first = $derived(history.bars[0]?.session ?? '');
	let last = $derived(history.bars.at(-1)?.session ?? '');
	let availableAt = $derived(
		history.bars.reduce((latest, bar) => (bar.availableAt > latest ? bar.availableAt : latest), '')
	);
	let showVolume = $derived(history.bars.some(({ volume }) => volume !== null));
	let daily: ChartPoint[] = $derived(
		history.bars.map(({ session, open, high, low, close, volume }) => ({
			session,
			open,
			high,
			low,
			close,
			volume,
			sma20: null,
			sma50: null,
			sma200: null,
			rsi14: null,
			macd: null,
			macdSignal: null,
			macdHistogram: null
		}))
	);
</script>

<svelte:head><title>{instrument.symbol} · {t.history} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data?source=csv')}>
	<Icon name="back" size={16} />
	{t.backToSearch}
</a>
<div class="page-heading research-page-header">
	<div>
		<h1>{instrument.symbol}</h1>
		<p>{t.ownerSource} · {t.bases[history.metadata.basis]} · {instrument.currency}</p>
	</div>
</div>

<section class="panel csv-history" aria-labelledby="csv-history-heading">
	<div class="panel-head">
		<h2 id="csv-history-heading" class="research-section-title">{t.history}</h2>
	</div>
	<div class="panel-body history-body">
		<CsvDatasetDetails metadata={history.metadata} {locale} />
		<dl class="observed">
			{#if first}
				<div>
					<dt>{t.dates}</dt>
					<dd><time datetime={first}>{first}</time> – <time datetime={last}>{last}</time></dd>
				</div>
			{/if}
			<div>
				<dt>{t.totalRows}</dt>
				<dd class="numeric">{number(daily.length, locale)}</dd>
			</div>
			{#if availableAt}
				<div>
					<dt>{t.availability} (UTC)</dt>
					<dd><time datetime={availableAt}>{localDateTime(availableAt, 'UTC', locale)}</time></dd>
				</div>
			{/if}
		</dl>
		<form
			class="dates"
			method="get"
			action={resolve('/market-data/csv/[id]', { id: instrument.id })}
		>
			<label
				>{t.dateFrom}<input
					type="date"
					name="from"
					value={data.range.from || first}
					required
				/></label
			>
			<label>{t.dateTo}<input type="date" name="to" value={data.range.to || last} required /></label
			>
			<button class="button" type="submit">{t.applyDates}</button>
			{#if data.range.from}
				<a class="text-link" href={resolve('/market-data/csv/[id]', { id: instrument.id })}
					>{t.resetDates}</a
				>
			{/if}
		</form>
		{#if history.limited}<p class="small muted">{t.historyLimit}</p>{/if}
		{#if !daily.length}<p class="muted">{t.historyEmpty}</p>{/if}
	</div>
</section>

{#if daily.length}
	<PriceChart
		{daily}
		session=""
		currency={instrument.asset === 'index' ? market.indexPoints : instrument.currency}
		{locale}
		showIndicators={false}
		{showVolume}
	/>
{/if}

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.csv-history {
		margin-block-end: 16px;
	}
	.history-body {
		display: grid;
		gap: 14px;
	}
	.observed,
	.dates {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 18px;
		margin: 0;
		align-items: end;
	}
	.observed dt {
		color: var(--muted);
		font-size: 12px;
	}
	.observed dd {
		margin: 2px 0 0;
		font-size: 13px;
		font-weight: 650;
	}
	.dates label {
		display: grid;
		min-width: 0;
		gap: 5px;
		font-size: 13px;
		font-weight: 650;
	}
	.dates input {
		min-width: 0;
		width: 100%;
		min-height: 44px;
		padding-inline: 8px;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--bg);
		color: var(--text);
		font: inherit;
	}
</style>
