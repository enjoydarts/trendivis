<script lang="ts">
	import { resolve } from '$app/paths';
	import { analysisMessages, runStatusKey } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import PrivateRetentionPanel from '$lib/components/PrivateRetentionPanel.svelte';
	import { messages, number } from '$lib/ui';
	import { watchlistRunMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let t = $derived(watchlistRunMessages[data.locale]);
	let a = $derived(analysisMessages[data.locale]);
	let ui = $derived(messages[data.locale]);
	let journal = $derived(data.journal);
	let detail = $derived(data.detail);
	let dateFormatter = $derived(
		new Intl.DateTimeFormat(data.locale, {
			timeZone: 'Asia/Tokyo',
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23'
		})
	);
	let durationFormatter = $derived(
		new Intl.NumberFormat(data.locale, { style: 'unit', unit: 'second', maximumFractionDigits: 1 })
	);
	const route = '/market-data/watchlist/analysis/runs';
	const statuses = ['queued', 'active', 'complete', 'partial', 'failed'] as const;
	type Selection = typeof data.selected;

	function queryFor({ status, before, runKey, failureAfter }: Selection) {
		const query = new URLSearchParams();
		if (status !== 'all') query.set('status', status);
		if (before !== null) query.set('before', String(before));
		if (runKey) query.set('run', runKey);
		if (failureAfter) query.set('afterFailure', failureAfter);
		return query;
	}

	function journalPath(
		changes: Partial<Selection>,
		anchor: 'run-list' | 'run-detail' | 'run-failures'
	) {
		const query = queryFor({ ...data.selected, ...changes });
		return `${route}${query.size ? `?${query}` : ''}#${anchor}` as const;
	}

	function rankingPath(runKey: string, sessionDate: string) {
		const query = new URLSearchParams({ rankingRun: runKey, date: sessionDate });
		return `/market-data/watchlist/analysis?${query}#watchlist-ranking` as const;
	}

	function retryAction() {
		const query = queryFor(data.selected);
		return query.size ? `?/retry&${query}#run-detail` : '?/retry#run-detail';
	}

	function retentionAction(name: 'purge' | 'continueCleanup') {
		const query = queryFor({ ...data.selected, failureAfter: null });
		return `?/${name}&${query}#run-retention`;
	}

	function duration(start: string | null, finish: string | null) {
		if (!start || !finish) return '—';
		const millis = Date.parse(finish) - Date.parse(start);
		return Number.isFinite(millis) && millis >= 0 ? durationFormatter.format(millis / 1000) : '—';
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/watchlist/analysis')}>
	<Icon name="back" size={15} />
	{t.back}
</a>

<div class="page-heading research-page-header">
	<h1>{t.title}</h1>
	<a class="text-link" href={resolve('/market-data')}>{t.marketData}</a>
</div>

{#snippet stamp(date: string | null)}
	{#if date}
		<time datetime={date} title={date}>{dateFormatter.format(new Date(date))}</time>
	{:else}
		—
	{/if}
{/snippet}

<div class="panel-stack">
	<section class="panel" aria-labelledby="run-publication">
		<div class="panel-head">
			<h2 id="run-publication" class="research-section-title">{t.publication}</h2>
			{#if journal.publication}
				{@const publication = journal.publication}
				<a class="button" href={resolve(rankingPath(publication.runKey, publication.sessionDate))}
					>{t.viewRanking}</a
				>
			{/if}
		</div>
		{#if journal.publication}
			<dl class="panel-body journal-metrics">
				<div>
					<dt>{t.session}</dt>
					<dd>
						<time datetime={journal.publication.sessionDate}>{journal.publication.sessionDate}</time
						>
					</dd>
				</div>
				<div>
					<dt>{t.published}</dt>
					<dd>{@render stamp(journal.publication.publishedAt)}</dd>
				</div>
			</dl>
		{:else}
			<p class="panel-body muted">{t.noPublication}</p>
		{/if}
	</section>

	<section class="panel" aria-labelledby="run-list">
		<div class="panel-head">
			<h2 id="run-list" class="research-section-title">{t.recent}</h2>
		</div>
		<form class="panel-body actions" method="get" action={resolve(route)}>
			{#if data.selected.runKey}
				<input type="hidden" name="run" value={data.selected.runKey} />
			{/if}
			{#if data.selected.failureAfter}
				<input type="hidden" name="afterFailure" value={data.selected.failureAfter} />
			{/if}
			<label>
				{t.status}
				<select name="status" value={data.selected.status}>
					<option value="all">{t.allStatuses}</option>
					{#each statuses as status (status)}
						<option value={status}>{a[runStatusKey[status]]}</option>
					{/each}
				</select>
			</label>
			<button class="button" type="submit">{t.apply}</button>
		</form>
		{#if journal.items.length}
			<div class="table-wrap">
				<table class="table" aria-labelledby="run-list">
					<thead>
						<tr>
							<th scope="col">{t.session}</th>
							<th scope="col">{t.status}</th>
							<th scope="col" class="numeric">{t.processed}</th>
							<th scope="col" class="numeric">{t.failed}</th>
							<th scope="col" class="numeric">{t.attempts}</th>
							<th scope="col">{t.details}</th>
						</tr>
					</thead>
					<tbody>
						{#each journal.items as run (run.runKey)}
							<tr>
								<th scope="row">
									<time datetime={run.sessionDate}>{run.sessionDate}</time>
									<div class="small muted">{@render stamp(run.createdAt)}</div>
								</th>
								<td>{a[runStatusKey[run.status]]}</td>
								<td class="numeric">
									{number(run.completedCount, data.locale)} / {number(
										run.eligibleCount,
										data.locale
									)}
								</td>
								<td class="numeric">{number(run.failedCount, data.locale)}</td>
								<td class="numeric">{number(run.attempts, data.locale)}</td>
								<td>
									<a
										class="text-link"
										href={resolve(
											journalPath({ runKey: run.runKey, failureAfter: null }, 'run-detail')
										)}
										aria-current={detail?.run.runKey === run.runKey ? 'true' : undefined}
										>{t.viewDetails}</a
									>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<p class="panel-body muted">{t.noRuns}</p>
		{/if}
		{#if data.selected.before !== null || journal.nextBefore !== null}
			<nav class="panel-body actions" aria-label={t.runPages}>
				{#if data.selected.before !== null}
					<a class="button" href={resolve(journalPath({ before: null }, 'run-list'))}>{t.newest}</a>
				{/if}
				{#if journal.nextBefore !== null}
					<a
						class="button"
						rel="next"
						href={resolve(journalPath({ before: journal.nextBefore }, 'run-list'))}
					>
						{t.older}
					</a>
				{/if}
			</nav>
		{/if}
	</section>

	{#if form?.runError && !detail}
		<p class="panel panel-body negative" role="alert">{t.errors[form.runError]}</p>
	{/if}
	{#if detail}
		{@const run = detail.run}
		<section class="panel" aria-labelledby="run-detail">
			<div class="panel-head">
				<h2 id="run-detail" class="research-section-title">{t.details}</h2>
				<div class="actions">
					{#if run.status === 'complete' && run.publishedAt}
						<a class="button" href={resolve(rankingPath(run.runKey, run.sessionDate))}
							>{t.viewRanking}</a
						>
					{/if}
					{#if detail.canRetry}
						<form method="post" action={retryAction()}>
							<input type="hidden" name="runKey" value={run.runKey} />
							<input type="hidden" name="expectedAttempt" value={run.attempts} />
							<button class="button" type="submit">{t.retry}</button>
						</form>
					{/if}
				</div>
			</div>
			<div class="panel-body controls">
				{#if form?.runError}
					<p class="negative" role="alert">{t.errors[form.runError]}</p>
				{/if}
				<dl class="journal-metrics">
					<div class="run-id">
						<dt>{t.runId}</dt>
						<dd><code>{run.runKey}</code></dd>
					</div>
					<div>
						<dt>{t.status}</dt>
						<dd>{a[runStatusKey[run.status]]}</dd>
					</div>
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={run.sessionDate}>{run.sessionDate}</time></dd>
					</div>
					<div>
						<dt>{t.cutoff}</dt>
						<dd>{@render stamp(run.inputCutoffAt)}</dd>
					</div>
					<div>
						<dt>{t.queued}</dt>
						<dd>{@render stamp(run.createdAt)}</dd>
					</div>
					<div>
						<dt>{t.started}</dt>
						<dd>{@render stamp(run.startedAt)}</dd>
					</div>
					<div>
						<dt>{t.finished}</dt>
						<dd>{@render stamp(run.finishedAt)}</dd>
					</div>
					<div>
						<dt>{t.duration}</dt>
						<dd>{duration(run.startedAt, run.finishedAt)}</dd>
					</div>
					<div>
						<dt>{t.published}</dt>
						<dd>{@render stamp(run.publishedAt)}</dd>
					</div>
					{#if run.retryAfterAt}
						<div>
							<dt>{t.retryAfter}</dt>
							<dd>{@render stamp(run.retryAfterAt)}</dd>
						</div>
					{/if}
					<div>
						<dt>{t.eligible}</dt>
						<dd>{number(run.eligibleCount, data.locale)}</dd>
					</div>
					<div>
						<dt>{t.completed}</dt>
						<dd>{number(run.completedCount, data.locale)}</dd>
					</div>
					<div>
						<dt>{t.failed}</dt>
						<dd>{number(run.failedCount, data.locale)}</dd>
					</div>
					<div>
						<dt>{t.candidates}</dt>
						<dd>{number(run.candidateCount, data.locale)}</dd>
					</div>
					<div>
						<dt>{t.attempts}</dt>
						<dd>{number(run.attempts, data.locale)}</dd>
					</div>
					<div>
						<dt>{t.featureVersion}</dt>
						<dd><code>{run.featureVersion}</code></dd>
					</div>
					<div>
						<dt>{t.strategyVersion}</dt>
						<dd><code>{run.strategyVersion}</code></dd>
					</div>
					{#if run.error}
						<div>
							<dt>{t.reason}</dt>
							<dd>{run.error}</dd>
						</div>
					{/if}
				</dl>
			</div>
			{#if run.failedCount || detail.failures.items.length || data.selected.failureAfter}
				<div class="panel-body">
					<h3 id="run-failures">{t.instrumentFailures}</h3>
				</div>
				{#if detail.failures.items.length}
					<div class="table-wrap">
						<table class="table" aria-labelledby="run-failures">
							<thead
								><tr><th scope="col">{t.instrument}</th><th scope="col">{t.reason}</th></tr></thead
							>
							<tbody>
								{#each detail.failures.items as failure (failure.instrumentId)}
									<tr>
										<th scope="row">{failure.instrumentId}</th>
										<td>
											{#if Object.hasOwn(t.reasons, failure.reason)}
												{t.reasons[failure.reason as keyof typeof t.reasons]}
											{:else}
												<code>{failure.reason}</code>
											{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{:else}
					<p class="panel-body muted">{t.noFailureDetails}</p>
				{/if}
				{#if data.selected.failureAfter || detail.failures.nextAfter}
					<nav class="panel-body actions" aria-label={t.failurePages}>
						{#if data.selected.failureAfter}
							<a class="button" href={resolve(journalPath({ failureAfter: null }, 'run-failures'))}>
								{t.firstFailures}
							</a>
						{/if}
						{#if detail.failures.nextAfter}
							<a
								class="button"
								rel="next"
								href={resolve(
									journalPath({ failureAfter: detail.failures.nextAfter }, 'run-failures')
								)}
							>
								{ui.next}
							</a>
						{/if}
					</nav>
				{/if}
			{/if}
		</section>
	{/if}
	{#if data.retention}
		<PrivateRetentionPanel
			preview={data.retention}
			locale={data.locale}
			fresh={data.retentionFresh}
			error={form?.retentionError}
			purgeAction={retentionAction('purge')}
			cleanupAction={retentionAction('continueCleanup')}
		/>
	{/if}
</div>

<style>
	.journal-metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
		gap: 12px 20px;
	}
	.journal-metrics dt {
		color: var(--muted);
		font-size: 0.8rem;
	}
	.journal-metrics dd {
		margin: 2px 0 0;
		overflow-wrap: anywhere;
	}
	.run-id {
		grid-column: 1 / -1;
	}
</style>
