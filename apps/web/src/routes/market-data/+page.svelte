<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import { onMount } from 'svelte';
	import Icon from '$lib/components/Icon.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import {
		marketDataMessages,
		providerNames,
		providerSamples,
		type MarketImportProvider
	} from './messages';
	import { backfillMessages } from './backfill/messages';
	import { topixMessages } from './topix/messages';
	import { dailyRecoveryMessages } from './recovery/messages';
	import { csvMessages } from './csv/messages';
	import type { PageProps } from './$types';

	type Summary = Extract<PageProps['data'], { source: 'native' }>['imports'][number];

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(marketDataMessages[locale]);
	let csv = $derived(csvMessages[locale]);
	let native = $derived(data.source === 'native' ? data : null);
	let ui = $derived(messages[locale]);
	let provider = $state<MarketImportProvider>('jquants');
	let symbol = $state('');
	let from = $state('');
	let to = $state('');
	let ready = $state(false);
	let pending = $state(false);
	let result = $state.raw<Summary | null>(null);
	let error = $state('');
	let configured = $derived(native?.connections[provider].configured ?? false);
	let budget = $derived(native?.budgets[provider]);
	let errorMessage = $derived.by(() => {
		if (!error) return '';
		return Object.hasOwn(t.errors, error)
			? t.errors[error as keyof typeof t.errors]
			: t.errors.import_failed;
	});
	let latestByInstrument = $derived(
		new Map(native?.imports.map((entry) => [entry.instrument.id, entry]))
	);
	let repairPending = $state(false);

	onMount(() => {
		ready = true;
	});

	function selectProvider() {
		symbol = '';
		result = null;
		error = '';
	}

	function catalogParams(page: number) {
		const params = new URLSearchParams();
		if (data.source !== 'native') params.set('source', data.source);
		if (data.catalog.query) params.set('q', data.catalog.query);
		if (page > 1) params.set('page', String(page));
		return params;
	}

	function catalogLink(page: number) {
		const params = catalogParams(page);
		return params.size ? (`/market-data?${params}` as const) : '/market-data';
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!ready || pending || !configured) return;
		result = null;
		error = '';

		const dayCount = (Date.parse(to) - Date.parse(from)) / 86_400_000;
		if (!symbol.trim() || !Number.isFinite(dayCount) || dayCount < 0 || dayCount > 30) {
			error = 'invalid_request';
			return;
		}
		const startWeekday = new Date(from).getUTCDay();
		if (provider === 'jquants' && (startWeekday === 0 || startWeekday === 6)) {
			error = 'invalid_session';
			return;
		}

		pending = true;
		try {
			const response = await fetch(resolve('/api/v1/market-import'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				cache: 'no-store',
				body: JSON.stringify({ provider, symbol: symbol.trim(), from, to })
			});
			if (!response.ok) {
				const failure = (await response.json()) as { error?: { code?: string } };
				error = failure.error?.code ?? 'import_failed';
				return;
			}
			result = (await response.json()) as Summary;
		} catch {
			error = 'import_failed';
		} finally {
			await invalidateAll().catch(() => undefined);
			pending = false;
		}
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>
			{data.source === 'us-etf'
				? locale === 'ja'
					? 'EODHDから日次で保存した米国ETFを確認できます。'
					: 'Browse US ETFs saved from EODHD daily prices.'
				: data.source === 'csv'
					? csv.catalogDescription
					: t.description}
		</p>
	</div>
	<div class="research-page-actions">
		<a class="button" href={resolve('/market-data/indices')}
			>{locale === 'ja' ? '株価指数一覧' : 'Market indices'}</a
		>
		<a class="text-link" href="#market-tools-heading"
			>{locale === 'ja' ? '管理メニュー' : 'Tools'}</a
		>
	</div>
</div>

{#if data.source === 'native' && data.renewal}
	<section class="panel renewal-status">
		<div class="panel-head"><h2 class="research-section-title">朝刊の生成状況</h2></div>
		<div class="panel-body">
			{#each data.renewal as edition (edition.market)}
				<p>
					{edition.market === 'JP' ? '日本' : '米国'} · {edition.session} ·
					{edition.status === 'complete'
						? '公開済み'
						: `処理ブロック ${edition.next_chunk}/${edition.chunk_count}`}
					{#if edition.failures}
						· 再試行待ち ({edition.failures}回){/if}
				</p>
			{:else}<p>生成済みの朝刊はありません。</p>{/each}
		</div>
	</section>
{/if}
<div class="import-layout" class:with-import={Boolean(budget)}>
	{#if budget}
		<section class="panel" aria-labelledby="import-prices">
			<div class="panel-head">
				<h2 id="import-prices" class="research-section-title">{t.import}</h2>
			</div>
			<div class="panel-body">
				<form method="post" onsubmit={submit}>
					<label>
						{t.provider}
						<select bind:value={provider} disabled={!ready || pending} onchange={selectProvider}>
							<option value="jquants">{ui.JP} · J-Quants</option>
							<option value="eodhd">{ui.US} · EODHD</option>
						</select>
					</label>
					<p class="small muted" aria-live="polite">
						{t.importBudget(
							number(budget.day.remaining, locale),
							number(budget.month.remaining, locale)
						)}
					</p>
					{#if configured}
						<fieldset disabled={!ready || pending}>
							<div>
								<label>
									{t.symbol}
									<input
										bind:value={symbol}
										placeholder={providerSamples[provider]}
										aria-describedby="import-symbol-help"
										spellcheck="false"
										autocapitalize="characters"
										autocomplete="off"
										maxlength="24"
										required
									/>
								</label>
								<p id="import-symbol-help" class="small muted">
									{provider === 'jquants' ? t.jquantsExamples : t.eodhdExamples}
								</p>
							</div>
							<div class="dates">
								<label>
									{t.from}
									<input type="date" bind:value={from} aria-describedby="import-dates" required />
								</label>
								<label>
									{t.to}
									<input
										type="date"
										bind:value={to}
										min={from}
										aria-describedby="import-dates"
										required
									/>
								</label>
							</div>
							<p id="import-dates" class="small muted">
								{provider === 'jquants' ? t.japanRange : t.range}
							</p>
							<button class="button primary" type="submit">{t.import}</button>
						</fieldset>
					{:else}
						<p class="muted">{t.connect}</p>
					{/if}
				</form>
				<p class="import-feedback muted workspace-notice" role="status">
					{pending ? t.pending : result ? t.imported : ''}
				</p>
				<p class="import-feedback workspace-notice" role="alert">{errorMessage}</p>
				{#if result}
					<div class="import-summary">
						<p><strong>{result.instrument.symbol}</strong> · {providerNames[provider]}</p>
						<p class="small muted">
							{t.requestedDates}
							<time datetime={result.from}>{result.from}</time>
							–
							<time datetime={result.to}>{result.to}</time>
						</p>
						<dl class="summary-metrics">
							<div>
								<dt>{t.received}</dt>
								<dd>{number(result.received, locale)}</dd>
							</div>
							<div>
								<dt>{t.stored}</dt>
								<dd>{number(result.stored, locale)}</dd>
							</div>
							<div>
								<dt>{t.duplicates}</dt>
								<dd>{number(result.duplicates, locale)}</dd>
							</div>
							<div>
								<dt>{t.requests}</dt>
								<dd>{number(result.requests, locale)}</dd>
							</div>
						</dl>
						{#if result.received > 0}
							<a
								class="text-link"
								href={resolve(
									`/market-data/[id]?${new URLSearchParams({ from: result.from, to: result.to })}`,
									{ id: result.instrument.id }
								)}
							>
								{t.viewChart}
								<Icon name="arrow" size={16} />
							</a>
						{:else}
							<p class="small muted">{t.errors.no_bars}</p>
						{/if}
					</div>
				{/if}
			</div>
		</section>
	{/if}

	<section class="panel" aria-labelledby="imported-symbols">
		<div class="panel-head">
			<h2 id="imported-symbols" class="research-section-title">{t.collection}</h2>
		</div>
		<div class="panel-body catalog-controls">
			{#if data.source !== 'us-etf'}
				<p class="small muted">{data.source === 'csv' ? csv.catalogHint : t.catalogDescription}</p>
			{/if}
			<form class="catalog-search" method="get" action={resolve('/market-data')}>
				<label>
					{csv.catalogSource}
					<select name="source" value={data.source}>
						{#if data.nativeEnabled}<option value="native">{csv.nativeSource}</option>{/if}
						{#if data.etfEnabled}<option value="us-etf"
								>{locale === 'ja' ? '米国ETF' : 'US ETFs'}</option
							>{/if}
						<option value="csv">{csv.ownerSource}</option>
					</select>
				</label>
				<label>
					{t.catalogSearchLabel}
					<input
						type="search"
						name="q"
						value={data.catalog.query}
						maxlength={data.searchMaxLength}
						spellcheck="false"
					/>
				</label>
				<button class="button" type="submit">{t.catalogSearch}</button>
				{#if data.catalog.query}
					<a
						class="button"
						href={resolve(
							data.source === 'native' ? '/market-data' : `/market-data?source=${data.source}`
						)}>{t.catalogClearSearch}</a
					>
				{/if}
			</form>
			{#if data.source === 'native' && data.catalog.query}
				<p class="catalog-index-link">
					<a
						class="text-link"
						href={resolve(`/market-data/indices?${new URLSearchParams({ q: data.catalog.query })}`)}
						>{locale === 'ja' ? '指数アーカイブで検索' : 'Search index archive'}</a
					>
				</p>
			{/if}
			{#if native && data.catalog.needsRepair}
				<form
					method="post"
					action={resolve(`/market-data?/repair&${catalogParams(data.catalog.page)}`)}
					use:enhance={() => {
						repairPending = true;
						return async ({ update }) => {
							try {
								await update();
							} finally {
								repairPending = false;
							}
						};
					}}
				>
					<p class="small muted">{t.catalogRepairDescription}</p>
					<button class="button" type="submit" disabled={repairPending}>
						{repairPending ? t.catalogRepairPending : t.catalogRepair}
					</button>
				</form>
			{/if}
			{#if form?.repairUnavailable}
				<p class="workspace-notice" role="alert">{t.catalogRepairUnavailable}</p>
			{:else if form?.repair}
				<p class="small muted workspace-notice" role="status">
					{t.catalogRepairResult(
						number(form.repair.indexed, locale),
						number(form.repair.failed, locale)
					)}
				</p>
			{/if}
		</div>
		{#if data.instruments.length}
			<ul class="symbol-list">
				{#each data.instruments as instrument (instrument.id)}
					{@const dataset = 'csvMetadata' in instrument ? instrument.csvMetadata : null}
					{@const latest = latestByInstrument.get(instrument.id)}
					{@const source =
						instrument.provider === 'csv'
							? csv.ownerSource
							: (providerNames[instrument.provider as MarketImportProvider] ?? instrument.provider)}
					<li>
						<a
							class="symbol-link"
							href={resolve(
								data.source === 'us-etf'
									? '/companies/[id]'
									: dataset
										? '/market-data/csv/[id]'
										: '/market-data/[id]',
								{
									id: instrument.id
								}
							)}
						>
							<div class="symbol-title">
								<strong>{instrument.symbol}</strong>
								{#if !dataset}<span class="small muted">{instrumentName(instrument, locale)}</span
									>{/if}
							</div>
							<div class="symbol-source">
								<span>
									{source} · {data.source === 'us-etf' ? `${instrument.mic} · ` : ''}{dataset
										? `${instrument.mic} · ${csv.bases[dataset.basis]} · `
										: ''}{instrument.asset === 'index'
										? `${t.indexLabel} · `
										: ''}{instrument.currency}
								</span>
								{#if latest}
									<span class="small muted">
										{t.requestedDates}
										<time datetime={latest.from}>{latest.from}</time>
										–
										<time datetime={latest.to}>{latest.to}</time>
									</span>
									<span class="small muted">
										{t.lastObserved}
										<time datetime={latest.observedAt}>
											{localDateTime(latest.observedAt, 'UTC', locale)} UTC
										</time>
									</span>
								{/if}
							</div>
							<span class="symbol-arrow"><Icon name="arrow" size={16} /></span>
						</a>
					</li>
				{/each}
			</ul>
		{:else if data.catalog.page > 1}
			<p class="empty">
				<a class="text-link" href={resolve(catalogLink(1))}>{t.catalogFirstPage}</a>
			</p>
		{:else}
			<p class="empty">
				{data.catalog.query
					? t.catalogNoMatches
					: data.source === 'csv'
						? csv.catalogEmpty
						: data.source === 'us-etf'
							? locale === 'ja'
								? '日次取り込みで米国ETFの株価が保存されると、ここに表示されます。'
								: 'US ETFs appear here after the daily import saves prices.'
							: t.empty}
			</p>
		{/if}
		{#if data.catalog.page > 1 || data.catalog.hasNext}
			<nav class="panel-body catalog-pagination" aria-label={t.catalogPagination}>
				{#if data.catalog.page > 1}
					<a class="button" href={resolve(catalogLink(data.catalog.page - 1))} rel="prev">
						{t.catalogPreviousPage}
					</a>
				{/if}
				<span class="small muted" aria-current="page"
					>{t.catalogPage(number(data.catalog.page, locale))}</span
				>
				{#if data.catalog.hasNext}
					<a class="button" href={resolve(catalogLink(data.catalog.page + 1))} rel="next">
						{t.catalogNextPage}
					</a>
				{/if}
			</nav>
		{/if}
	</section>
</div>

<section class="panel market-tools-panel" aria-labelledby="market-tools-heading">
	<div class="panel-head">
		<h2 id="market-tools-heading" class="research-section-title">
			{locale === 'ja' ? '市場データの操作' : 'Market data tools'}
		</h2>
		{#if data.renewalEnabled}<a
				class="text-link"
				href={resolve('/today?detail=collection#market-details')}
				>{locale === 'ja' ? '日米の取得状況を見る' : 'View collection status'}</a
			>{/if}
	</div>
	<nav
		class="panel-body market-tool-groups"
		aria-label={locale === 'ja' ? '市場データの管理' : 'Market data tools'}
	>
		<div class="market-tool-group">
			<h3>{locale === 'ja' ? '取り込み' : 'Import'}</h3>
			<a class="button" href={resolve('/market-data/csv')}>{csv.importTitle}</a>
			{#if data.source === 'native' && data.newsEnabled}<a
					class="button"
					href={resolve('/market-data/news')}
					>{locale === 'ja' ? '関連記事の取り込み' : 'Import related news'}</a
				>{/if}
		</div>
		<div class="market-tool-group">
			<h3>{locale === 'ja' ? '更新と復旧' : 'Updates and recovery'}</h3>
			{#if native?.backfillAvailable}<a class="button" href={resolve('/market-data/backfill')}
					>{backfillMessages[locale].title}</a
				>{/if}
			<a class="button" href={resolve('/market-data/topix')}>{topixMessages[locale].title}</a>
			<a class="button" href={resolve('/market-data/recovery')}
				>{dailyRecoveryMessages[locale].title}</a
			>
		</div>
		<div class="market-tool-group">
			<h3>{locale === 'ja' ? '設定と分析' : 'Settings and analysis'}</h3>
			<a class="button" href={resolve('/market-data/budget')}>{t.budgetSettings}</a>
			{#if native}
				<a class="button" href={resolve('/market-data/watchlist')}>
					<Icon name="filter" size={16} />
					{t.watchlist}
				</a>
				<a class="button" href={resolve('/connections')}>
					<Icon name="plug" size={16} />
					{t.credentials}
				</a>
			{/if}
		</div>
	</nav>
</section>

<style>
	.renewal-status {
		margin-block-end: var(--page-section-gap);
	}
	.market-tools-panel {
		margin-block-start: var(--page-section-gap);
	}
	.market-tool-groups {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 16px;
	}
	.market-tool-group {
		display: grid;
		align-content: start;
		gap: 8px;
		min-width: 0;
	}
	.market-tool-group h3 {
		margin-block-end: 2px;
		font-size: 0.9rem;
	}
	.market-tool-group .button {
		justify-content: flex-start;
		white-space: normal;
		text-align: start;
	}
	@media (max-width: 767px) {
		.market-tool-groups {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 14px;
		}
	}
	.import-layout {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-items: start;
		gap: 16px;
	}
	.catalog-index-link {
		margin: 0;
	}
	form,
	fieldset {
		display: grid;
		gap: 14px;
	}
	fieldset {
		min-width: 0;
		margin: 0;
		padding: 0;
		border: 0;
	}
	label {
		display: grid;
		gap: 6px;
		min-width: 0;
		font-weight: 650;
	}
	input,
	select {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 8px 11px;
		border-radius: var(--control-radius);
		background: var(--surface);
		font-weight: 400;
	}
	#import-symbol-help {
		margin-block-start: 6px;
	}
	.dates {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
	}
	button {
		justify-self: start;
	}
	.import-feedback:empty {
		position: absolute;
	}
	.import-feedback:not(:empty) {
		margin-block-start: 12px;
	}
	.import-summary {
		margin-block-start: 12px;
		padding-block-start: 12px;
		border-top: 1px solid var(--border);
	}
	.summary-metrics {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 16px;
		margin-block: 10px 0;
	}
	.summary-metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.summary-metrics dd {
		margin: 0;
		font-weight: 650;
	}
	.catalog-controls {
		display: grid;
		gap: 12px;
	}
	.catalog-search,
	.catalog-pagination {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px;
	}
	.catalog-search label {
		flex: 1 1 170px;
	}
	.catalog-pagination {
		align-items: center;
	}
	.symbol-list {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.symbol-list li + li {
		border-top: 1px solid var(--border);
	}
	.symbol-link {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto auto;
		align-items: center;
		gap: 10px;
		min-height: 54px;
		padding: 10px 18px;
	}
	.symbol-link:hover {
		background: var(--panel-raised);
	}
	.symbol-link:focus-visible {
		outline-offset: -3px;
	}
	.symbol-title,
	.symbol-source {
		display: grid;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.symbol-source {
		text-align: end;
	}
	.symbol-arrow {
		display: flex;
	}
	@media (min-width: 1080px) {
		.import-layout.with-import {
			grid-template-columns: minmax(280px, min(400px, 38%)) minmax(0, 1fr);
		}
	}
	@media (max-width: 420px) {
		.dates {
			grid-template-columns: minmax(0, 1fr);
		}
		.symbol-link {
			grid-template-columns: minmax(0, 1fr) auto;
			row-gap: 4px;
		}
		.symbol-source {
			grid-column: 1;
			text-align: start;
		}
		.symbol-arrow {
			grid-column: 2;
			grid-row: 1 / span 2;
		}
	}
</style>
