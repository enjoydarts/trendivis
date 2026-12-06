<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import { analysisMessages, runStatusKey } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import { marketDataMessages } from '../../messages';
	import { watchlistAnalysisMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(watchlistAnalysisMessages[locale]);
	let a = $derived(analysisMessages[locale]);
	let ui = $derived(messages[locale]);
	let market = $derived(marketDataMessages[locale]);
	let preparation = $derived(data.preparation);
	let run = $derived(data.run);
	let publication = $derived(data.publication);
	let scheduled = $derived(data.scheduled);
	let command = $derived(run ? 'pnpm analysis:private --run ' + run.runKey : '');
	let copyFeedback: 'copied' | 'copyManually' | null = $state(null);
	const timeZone = 'Asia/Tokyo';

	function params() {
		const query = new URLSearchParams();
		const { preparationId, runKey, direction, date } = data.selected;
		if (preparationId) query.set('preparation', preparationId);
		if (runKey) query.set('run', runKey);
		if (direction !== 'all') query.set('direction', direction);
		if (date) query.set('date', date);
		return query;
	}

	function action(name: 'prepare' | 'advance' | 'queue' | 'retry') {
		const query = params();
		return query.size ? `?/${name}&${query}` : `?/${name}`;
	}

	function directionLabel(direction: 'bull' | 'bear' | 'conflict') {
		return direction === 'bull' ? ui.bullish : direction === 'bear' ? ui.bearish : a.conflict;
	}

	function reasonLabel(reason: string) {
		if (Object.hasOwn(t.exclusionReasons, reason)) {
			return t.exclusionReasons[reason as keyof typeof t.exclusionReasons];
		}
		if (Object.hasOwn(market.preparation, reason)) {
			return market.preparation[reason as keyof typeof market.preparation];
		}
		return t.exclusionFallback;
	}

	function scheduleReasonLabel(reason: string) {
		return Object.hasOwn(t.scheduleReasons, reason)
			? t.scheduleReasons[reason as keyof typeof t.scheduleReasons]
			: reasonLabel(reason);
	}

	function scheduledPreparationParams(preparationId: string) {
		const query = params();
		query.set('preparation', preparationId);
		query.delete('run');
		return query;
	}

	function symbolOf(id: string) {
		return id.replace(/^jquants:/, '');
	}

	async function copyCommand() {
		try {
			await navigator.clipboard.writeText(command);
			copyFeedback = 'copied';
		} catch {
			copyFeedback = 'copyManually';
		}
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/watchlist')}>
	<Icon name="back" size={15} />
	{t.watchlist}
</a>

<div class="page-heading">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
</div>

{#snippet exclusions(rows: readonly { instrumentId: string; reason: string }[])}
	{#if rows.length}
		<div class="table-wrap">
			<table class="table" aria-label={t.excluded}>
				<thead>
					<tr>
						<th scope="col">{market.symbol}</th>
						<th scope="col">{a.reason}</th>
					</tr>
				</thead>
				<tbody>
					{#each rows as row (row.instrumentId)}
						<tr>
							<th scope="row">{symbolOf(row.instrumentId)}</th>
							<td>{reasonLabel(row.reason)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
{/snippet}

<div class="panel-stack">
	{#if scheduled}
		<section class="panel" aria-labelledby="watchlist-schedule">
			<div class="panel-head">
				<h2 id="watchlist-schedule">{t.schedule}</h2>
				<a
					class="text-link"
					href={resolve(`/market-data/watchlist/analysis?${params()}`)}
					data-sveltekit-reload>{t.refresh}</a
				>
			</div>
			<div class="panel-body controls">
				<p role="status">{t.scheduleStatus[scheduled.status]}</p>
				<dl class="metrics">
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={scheduled.session}>{scheduled.session}</time></dd>
					</div>
					{#if scheduled.status === 'waiting' && scheduled.reason}
						{@const nextCheck = new Date(scheduled.availableAt).toISOString()}
						<div>
							<dt>{t.scheduleNextCheck}</dt>
							<dd>
								<time datetime={nextCheck}>{localDateTime(nextCheck, timeZone, locale)}</time>
							</dd>
						</div>
					{/if}
				</dl>
				{#if scheduled.reason}<p class="small muted">
						{scheduleReasonLabel(scheduled.reason)}
					</p>{/if}
				{#if scheduled.preparationId && scheduled.preparationId !== preparation?.id}
					<a
						class="text-link"
						href={resolve(
							`/market-data/watchlist/analysis?${scheduledPreparationParams(scheduled.preparationId)}`
						)}>{t.openScheduledPreparation}</a
					>
				{/if}
			</div>
		</section>
	{/if}
	<section class="panel" aria-labelledby="watchlist-preparation">
		<div class="panel-head">
			<h2 id="watchlist-preparation">{t.preparation}</h2>
			{#if preparation}
				<a
					class="text-link"
					href={resolve(`/market-data/watchlist/analysis?${params()}`)}
					data-sveltekit-reload>{t.refresh}</a
				>
			{/if}
		</div>
		<div class="panel-body controls">
			<form class="actions" method="post" action={action('prepare')}>
				<label>
					{t.session}
					<input
						name="session"
						type="date"
						value={form?.session ?? preparation?.session ?? ''}
						required
					/>
				</label>
				<button class="button" type="submit">{t.prepare}</button>
			</form>

			{#if form?.error}
				<p class="negative" role="alert">
					{form.error === 'watchlist_limit'
						? t.errors.watchlist_limit(number(data.limit, locale))
						: t.errors[form.error]}
				</p>
			{/if}

			{#if preparation}
				{@const status =
					preparation.status === 'ready' && preparation.ready === 0
						? 'blocked'
						: preparation.status}
				<p role="status">{t.preparationStatus[status]}</p>
				<dl class="metrics">
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={preparation.session}>{preparation.session}</time></dd>
					</div>
					<div>
						<dt>{t.benchmark}</dt>
						<dd>TOPIX · {t.benchmarkStatus[preparation.benchmarkStatus]}</dd>
					</div>
					<div>
						<dt>{t.ready}</dt>
						<dd>{number(preparation.ready, locale)}</dd>
					</div>
					<div>
						<dt>{t.remaining}</dt>
						<dd>{number(preparation.remaining, locale)}</dd>
					</div>
				</dl>
				{#if preparation.benchmarkExclusion}
					<p class="small muted">{reasonLabel(preparation.benchmarkExclusion)}</p>
				{/if}
				{#if status === 'preparing' && !preparation.active}
					<form method="post" action={action('advance')}>
						<button class="button" type="submit">{t.advance}</button>
					</form>
				{:else if status === 'ready' && !preparation.runKey}
					<form method="post" action={action('queue')}>
						<button class="button primary" type="submit">{a.queue}</button>
					</form>
				{:else if status === 'blocked' && preparation.status === 'ready'}
					<p class="small muted">{t.noEligible}</p>
				{/if}
			{/if}
		</div>
		{#if preparation}{@render exclusions(preparation.exclusions)}{/if}
	</section>

	{#if run}
		<section class="panel" aria-labelledby="watchlist-analysis-run">
			<div class="panel-head">
				<h2 id="watchlist-analysis-run">{t.run}</h2>
				<a
					class="text-link"
					href={resolve(`/market-data/watchlist/analysis?${params()}`)}
					data-sveltekit-reload>{t.refresh}</a
				>
			</div>
			<div class="panel-body controls">
				<p role="status">{a[runStatusKey[run.status]]}</p>
				<dl class="metrics">
					<div>
						<dt>{t.runId}</dt>
						<dd class="run-key"><code>{run.runKey}</code></dd>
					</div>
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={run.session}>{run.session}</time></dd>
					</div>
					{#if run.status === 'queued' && run.retryAfterAt}
						<div>
							<dt>{a.runRetryAt}</dt>
							<dd>
								<time datetime={run.retryAfterAt}>
									{localDateTime(run.retryAfterAt, timeZone, locale)}
								</time>
							</dd>
						</div>
					{/if}
				</dl>
				{#if run.status === 'queued' || run.status === 'active'}
					<div class="actions">
						<label class="worker-command">
							{t.command}
							<input value={command} readonly spellcheck="false" />
						</label>
						<button class="button" type="button" onclick={copyCommand}>{t.copy}</button>
					</div>
					{#if copyFeedback}<p class="small muted" role="status">{t[copyFeedback]}</p>{/if}
				{:else if (run.status === 'partial' || run.status === 'failed') && run.retryAfterAt}
					<form method="post" action={action('retry')}>
						<button class="button" type="submit">{t.retry}</button>
					</form>
				{/if}
			</div>
		</section>
	{/if}

	<section class="panel" aria-labelledby="watchlist-ranking">
		<div class="panel-head">
			<h2 id="watchlist-ranking">{t.publication}</h2>
			{#if publication?.stale}<span class="warning small">{t.stale}</span>{/if}
		</div>
		{#if publication}
			<div class="panel-body controls">
				<dl class="metrics">
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={publication.session}>{publication.session}</time></dd>
					</div>
					<div>
						<dt>{a.publishedAt}</dt>
						<dd>
							<time datetime={publication.publishedAt}>
								{localDateTime(publication.publishedAt, timeZone, locale)}
							</time>
						</dd>
					</div>
					<div>
						<dt>{t.benchmark}</dt>
						<dd>{instrumentName(publication.benchmark, locale)}</dd>
					</div>
					<div>
						<dt>{t.requested}</dt>
						<dd>{number(publication.requested, locale)}</dd>
					</div>
					<div>
						<dt>{t.included}</dt>
						<dd>{number(publication.included, locale)}</dd>
					</div>
				</dl>
			</div>
		{/if}
		<form
			class="panel-body actions"
			method="get"
			action={resolve('/market-data/watchlist/analysis')}
		>
			{#if data.selected.preparationId}
				<input type="hidden" name="preparation" value={data.selected.preparationId} />
			{/if}
			{#if data.selected.runKey}<input type="hidden" name="run" value={data.selected.runKey} />{/if}
			<label>
				{t.rankingDate}
				<input name="date" type="date" value={data.selected.date ?? ''} />
			</label>
			<label>
				{ui.direction}
				<select name="direction" value={data.selected.direction}>
					<option value="all">{t.allDirections}</option>
					<option value="bull">{ui.bullish}</option>
					<option value="bear">{ui.bearish}</option>
					<option value="conflict">{a.conflict}</option>
				</select>
			</label>
			<button class="button" type="submit">{t.applyFilter}</button>
		</form>
		{#if publication}
			{#if publication.rankings.length}
				<div class="table-wrap">
					<table class="table" aria-labelledby="watchlist-ranking">
						<thead>
							<tr>
								<th scope="col">{a.rank}</th>
								<th scope="col">{market.symbol}</th>
								<th scope="col">{ui.direction}</th>
								<th scope="col">{ui.score}</th>
								<th scope="col">{a.grade}</th>
							</tr>
						</thead>
						<tbody>
							{#each publication.rankings as row (row.instrumentId)}
								<tr>
									<td class="numeric">{number(row.rank, locale)}</td>
									<th scope="row">
										{row.instrument?.symbol ?? symbolOf(row.instrumentId)}
										{#if row.instrument}
											<div class="small muted">{instrumentName(row.instrument, locale)}</div>
										{/if}
									</th>
									<td>{directionLabel(row.direction)}</td>
									<td class="numeric">{number(row.score, locale, 1)}</td>
									<td>{row.grade ?? '—'}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty">{t.noRanking}</p>
			{/if}
			{@render exclusions(publication.exclusions)}
		{:else}
			<p class="empty">
				{data.selected.date ? t.noPublicationForDate(data.selected.date) : t.noPublication}
			</p>
		{/if}
	</section>
</div>

<style>
	.controls {
		display: grid;
		gap: 12px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px;
	}
	label {
		display: grid;
		gap: 4px;
	}
	input,
	select {
		min-height: 38px;
		min-width: 0;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
	}
	.worker-command {
		flex: 1 1 24rem;
	}
	.worker-command input {
		font-family: ui-monospace, monospace;
	}
	.run-key {
		overflow-wrap: anywhere;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 155px), 1fr));
		gap: 12px;
		margin: 0;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 2px 0 0;
	}
</style>
