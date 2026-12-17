<script lang="ts">
	/* eslint-disable svelte/no-navigation-without-resolve -- Internal paths are resolved before adding query parameters. */
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let ja = $derived(locale === 'ja');
	let format = $derived(new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }));
	function pageQuery(page: number) {
		const params = new URLSearchParams();
		if (data.query) params.set('q', data.query);
		if (data.date) params.set('date', data.date);
		params.set('page', String(page));
		return `?${params}`;
	}
	function indexHref(provider: string, code: string) {
		const href = resolve('/market-data/indices/[provider]/[code]', {
			provider,
			code
		});
		return data.date ? `${href}?${new URLSearchParams({ date: data.date })}` : href;
	}
</script>

<svelte:head><title>{ja ? '指数データ' : 'Index data'} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data')}>
	<Icon name="back" size={16} />{ja ? '市場データに戻る' : 'Back to market data'}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{ja ? '保存済み指数' : 'Saved indices'}</h1>
		<p>
			{ja
				? '各データソースから保存した最新の指数価格を検索します。'
				: 'Search the latest index prices saved from each provider.'}
		</p>
	</div>
</div>

<section class="panel" aria-labelledby="indices-heading">
	<div class="panel-head">
		<h2 id="indices-heading" class="research-section-title">{ja ? '指数一覧' : 'Index list'}</h2>
	</div>
	<div class="panel-body">
		<form method="GET" class="search-form" role="search">
			<label for="index-query">{ja ? '指数コードで検索' : 'Search by index code'}</label>
			<div>
				<input id="index-query" name="q" value={data.query} maxlength={data.searchLimit} />
				<label for="index-date">{ja ? '収集日' : 'Capture date'}</label>
				<input id="index-date" type="date" name="date" value={data.date} />
				<button class="button" type="submit">{ja ? '検索' : 'Search'}</button>
				{#if data.query}<a class="text-link" href={resolve('/market-data/indices')}
						>{ja ? 'クリア' : 'Clear'}</a
					>{/if}
			</div>
		</form>
		<p class="result-count">{ja ? `${data.total}件` : `${data.total} results`}</p>
		{#if data.items.length}
			<div class="table-scroll">
				<table>
					<thead
						><tr
							><th>{ja ? '指数' : 'Index'}</th><th>{ja ? 'コード' : 'Code'}</th><th
								>{ja ? 'データソース' : 'Provider'}</th
							><th>{ja ? '日付' : 'Date'}</th><th class="numeric"
								>{ja ? '終値（ポイント）' : 'Close (points)'}</th
							></tr
						></thead
					>
					<tbody
						>{#each data.items as item (`${item.provider}-${item.code}`)}
							<tr
								><td>{item.name}</td><td class="numeric"
									><a
										class="text-link"
										href={indexHref(item.provider, item.code)}
										aria-label={ja
											? `${item.symbol} ${item.name} のチャートを表示`
											: `View chart for ${item.symbol} ${item.name}`}>{item.symbol}</a
									></td
								><td>{item.provider === 'jquants' ? 'J-Quants' : 'EODHD'}</td><td
									><time datetime={item.date}>{item.date}</time></td
								><td class="numeric">{format.format(item.close)}</td></tr
							>
						{/each}</tbody
					>
				</table>
			</div>
			{#if data.pages > 1}
				<nav class="pagination" aria-label={ja ? 'ページ移動' : 'Pagination'}>
					{#if data.page > 1}<a
							class="text-link"
							href={resolve('/market-data/indices') + pageQuery(data.page - 1)}
							>{ja ? '前へ' : 'Previous'}</a
						>{/if}
					<span>{ja ? `${data.page} / ${data.pages}ページ` : `${data.page} / ${data.pages}`}</span>
					{#if data.page < data.pages}<a
							class="text-link"
							href={resolve('/market-data/indices') + pageQuery(data.page + 1)}
							>{ja ? '次へ' : 'Next'}</a
						>{/if}
				</nav>
			{/if}
		{:else}
			<p class="empty-state">
				{data.hasData
					? ja
						? '一致する指数はありません。'
						: 'No matching indices.'
					: ja
						? '保存済みの指数データはありません。'
						: 'No saved index data yet.'}
			</p>
		{/if}
	</div>
</section>

<style>
	.panel-body {
		display: grid;
		gap: 14px;
	}
	.search-form {
		display: grid;
		gap: 8px;
		max-width: 560px;
	}
	.search-form > div {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.search-form input {
		flex: 1;
		min-width: 180px;
		min-height: 42px;
		border: 1px solid var(--border);
		border-radius: 9px;
		padding: 8px 11px;
		background: var(--surface);
		color: var(--text);
	}
	.result-count {
		color: var(--muted);
		margin: 0;
	}
	.pagination {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 18px;
	}
	.table-scroll {
		overflow-x: auto;
	}
	table {
		width: 100%;
		border-collapse: collapse;
		text-align: left;
	}
	th,
	td {
		padding: 10px 12px;
		border-bottom: 1px solid var(--border);
		white-space: nowrap;
	}
	th {
		color: var(--muted);
		font-size: 13px;
	}
	.numeric {
		font-variant-numeric: tabular-nums;
	}
	.empty-state {
		color: var(--muted);
		padding: 16px 0;
	}
</style>
