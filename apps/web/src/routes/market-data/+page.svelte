<script lang="ts">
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
	import type { PageProps } from './$types';

	type Summary = PageProps['data']['imports'][number];

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(marketDataMessages[locale]);
	let ui = $derived(messages[locale]);
	let provider = $state<MarketImportProvider>('jquants');
	let symbol = $state('');
	let from = $state('');
	let to = $state('');
	let ready = $state(false);
	let pending = $state(false);
	let result = $state.raw<Summary | null>(null);
	let error = $state('');
	let configured = $derived(data.connections[provider].configured);
	let budget = $derived(data.budgets[provider]);
	let errorMessage = $derived.by(() => {
		if (!error) return '';
		return Object.hasOwn(t.errors, error)
			? t.errors[error as keyof typeof t.errors]
			: t.errors.import_failed;
	});
	let latestByInstrument = $derived(
		new Map(data.imports.map((entry) => [entry.instrument.id, entry]))
	);

	onMount(() => {
		ready = true;
	});

	function selectProvider() {
		symbol = '';
		result = null;
		error = '';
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

<div class="page-heading">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
	<div class="market-actions">
		<a class="button" href={resolve('/market-data/watchlist')}>
			<Icon name="filter" size={16} />
			{t.watchlist}
		</a>
		<a class="button" href={resolve('/market-data/budget')}>{t.budgetSettings}</a>
		<a class="button" href={resolve('/connections')}>
			<Icon name="plug" size={16} />
			{t.credentials}
		</a>
	</div>
</div>

<div class="import-layout">
	<section class="panel" aria-labelledby="import-prices">
		<div class="panel-head"><h2 id="import-prices">{t.import}</h2></div>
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
									aria-describedby={provider === 'eodhd' ? 'import-symbol-help' : undefined}
									spellcheck="false"
									autocapitalize="characters"
									autocomplete="off"
									maxlength="24"
									required
								/>
							</label>
							{#if provider === 'eodhd'}
								<p id="import-symbol-help" class="small muted">{t.eodhdExamples}</p>
							{/if}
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
			<p class="import-feedback muted" role="status">
				{pending ? t.pending : result ? t.imported : ''}
			</p>
			<p class="import-feedback negative" role="alert">{errorMessage}</p>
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

	<section class="panel" aria-labelledby="imported-symbols">
		<div class="panel-head"><h2 id="imported-symbols">{t.collection}</h2></div>
		{#if data.instruments.length}
			<ul class="symbol-list">
				{#each data.instruments as instrument (instrument.id)}
					{@const latest = latestByInstrument.get(instrument.id)}
					{@const source =
						providerNames[instrument.provider as MarketImportProvider] ?? instrument.provider}
					<li>
						<a class="symbol-link" href={resolve('/market-data/[id]', { id: instrument.id })}>
							<div class="symbol-title">
								<strong>{instrument.symbol}</strong>
								<span class="small muted">{instrumentName(instrument, locale)}</span>
							</div>
							<div class="symbol-source">
								<span>
									{source} · {instrument.asset === 'index'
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
		{:else}
			<p class="empty">{t.empty}</p>
		{/if}
	</section>
</div>

<style>
	.market-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.import-layout {
		display: grid;
		grid-template-columns: minmax(0, 400px) minmax(0, 1fr);
		align-items: start;
		gap: 16px;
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
		padding-inline: 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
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
	@media (max-width: 920px) {
		.import-layout {
			grid-template-columns: minmax(0, 1fr);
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
