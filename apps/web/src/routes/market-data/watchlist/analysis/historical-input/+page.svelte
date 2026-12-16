<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { number } from '$lib/ui';
	import { V03_ANALYSIS_CONFIG } from '@trendivis/core';
	import { instrumentName } from '@trendivis/providers/names';
	import { replayMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let t = $derived(replayMessages[data.locale]);
	let values = $derived(form && 'values' in form && form.values ? form.values : data.values);
	const requiredSessions = V03_ANALYSIS_CONFIG.warmup_bars + 1;
	let date = $derived(
		new Intl.DateTimeFormat(data.locale, {
			timeZone: 'Asia/Tokyo',
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23'
		})
	);

	function explanation(reason: string | null) {
		return reason && Object.hasOwn(t.reasons, reason)
			? t.reasons[reason as keyof typeof t.reasons]
			: '';
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/watchlist/analysis/universe')}>
	<Icon name="back" size={15} />
	{t.back}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.intro}</p>
	</div>
</div>

<div class="panel-stack">
	<section class="panel" aria-labelledby="replay-settings">
		<div class="panel-head">
			<h2 id="replay-settings" class="research-section-title">{t.settings}</h2>
		</div>
		<form method="post" action="?/create" class="panel-body filters">
			{#if form?.code}<p class="negative form-error" role="alert">{t.errors[form.code]}</p>{/if}
			<label>{t.session}<input type="date" name="session" value={values.session} required /></label>
			<div class="field">
				<label>
					{t.asOf}
					<input
						type="datetime-local"
						name="asOf"
						value={values.asOf}
						step="1"
						required
						aria-describedby="replay-cutoff"
					/>
				</label>
				<span id="replay-cutoff" class="small muted">{t.cutoffHelp}</span>
			</div>
			<div class="field codes">
				<label>
					{t.codes}
					<input
						name="codes"
						value={values.codes}
						maxlength="120"
						required
						aria-describedby="replay-codes"
					/>
				</label>
				<span id="replay-codes" class="small muted">{t.codeHelp}</span>
			</div>
			<div class="actions"><button class="button primary">{t.prepare}</button></div>
		</form>
	</section>

	{#if data.frame}
		{@const frame = data.frame}
		<section class="panel" aria-labelledby="replay-frame">
			<div class="panel-head">
				<h2 id="replay-frame" class="research-section-title">{t.frame}</h2>
				<span class="muted">{t.statuses[frame.status]}</span>
			</div>
			<dl class="panel-body metrics">
				<div>
					<dt>{t.progress}</dt>
					<dd class="numeric">
						{number(frame.processed, data.locale)}/{number(frame.total, data.locale)}
					</dd>
				</div>
				<div>
					<dt>{t.witnessed}</dt>
					<dd>
						<time datetime={frame.witnessedAt}>{date.format(new Date(frame.witnessedAt))}</time>
					</dd>
				</div>
				<div>
					<dt>{t.source}</dt>
					<dd><code>{frame.sourceHash}</code></dd>
				</div>
			</dl>
			<div class="table-wrap">
				<table class="table" aria-labelledby="replay-frame">
					<thead
						><tr
							><th scope="col">{t.code}</th><th scope="col">{t.instrument}</th><th scope="col"
								>{t.state}</th
							></tr
						></thead
					>
					<tbody>
						<tr
							><th scope="row" class="numeric">TOPIX</th><td>{t.topix}</td><td
								>{t.statuses[frame.benchmark.status]}
								{#if explanation(frame.benchmark.reason)}<div class="muted small">
										{explanation(frame.benchmark.reason)}
									</div>{/if}
								{#if frame.benchmark.historySessions}{@render historyProgress(
										frame.benchmark.historySessions
									)}{/if}
							</td></tr
						>
						{#each frame.items as item (item.code)}
							<tr
								><th scope="row" class="numeric">{item.code}</th><td
									>{item.instrument ? instrumentName(item.instrument, data.locale) : '—'}</td
								><td
									>{t.statuses[item.status]}
									{#if explanation(item.reason)}<div class="muted small">
											{explanation(item.reason)}
										</div>{/if}
									{#if item.historySessions}{@render historyProgress(item.historySessions)}{/if}
								</td></tr
							>
						{/each}
					</tbody>
				</table>
			</div>
			{#if frame.status === 'pending'}
				<form class="panel-body actions" method="post" action={`?/advance&frame=${frame.id}`}>
					<input type="hidden" name="frame" value={frame.id} />
					<button class="button primary">{t.advance}</button>
				</form>
			{:else if frame.status === 'ready'}
				<div class="panel-body actions">
					<a
						class="button primary"
						href={resolve(`/api/v1/private-analysis/historical-input/${frame.id}`)}>{t.download}</a
					>
				</div>
			{/if}
		</section>
	{/if}

	<section class="panel" aria-labelledby="replay-history">
		<div class="panel-head">
			<h2 id="replay-history" class="research-section-title">{t.saved}</h2>
		</div>
		{#if data.recent.length}
			<ul class="panel-body history">
				{#each data.recent as item (item.id)}
					<li>
						<a
							class="text-link"
							aria-current={item.id === data.frame?.id ? 'page' : undefined}
							href={resolve(`/market-data/watchlist/analysis/historical-input?frame=${item.id}`)}
						>
							<time datetime={item.session}>{item.session}</time>
							{item.items.map(({ code }) => code).join(', ')}
						</a>
						<span class="small muted"
							>{date.format(new Date(item.asOf))} · {t.statuses[item.status]}</span
						>
					</li>
				{/each}
			</ul>
		{:else}<p class="panel-body muted">{t.noSaved}</p>{/if}
	</section>
</div>

{#snippet historyProgress(sessions: number)}
	<div class="muted small">
		{t.seriesProgress}
		<span class="numeric"
			>{number(sessions, data.locale)}/{number(requiredSessions, data.locale)}</span
		>
	</div>
{/snippet}

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.filters {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		align-items: start;
		gap: 12px;
	}
	.field,
	.filters label {
		display: grid;
		min-width: 0;
		gap: 5px;
		font-size: 13px;
		color: var(--muted);
	}
	.filters input {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding-inline: 10px;
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 7px;
		color: var(--text);
		font: inherit;
	}
	.codes,
	.form-error,
	.filters .actions {
		grid-column: 1 / -1;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
		gap: 12px;
		margin: 0;
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.metrics dd {
		margin: 2px 0 0;
		overflow-wrap: anywhere;
	}
	.history {
		display: grid;
		gap: 12px;
		margin: 0;
		list-style: none;
	}
	.history li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
	}
	@media (max-width: 590px) {
		.filters {
			grid-template-columns: 1fr;
		}
	}
</style>
