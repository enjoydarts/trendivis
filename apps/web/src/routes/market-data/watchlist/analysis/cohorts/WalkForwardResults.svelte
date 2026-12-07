<script lang="ts">
	import type { V03ProspectiveWalkForwardReport } from '@trendivis/core';
	import type { PrivateWatchlistWalkForwardView } from '$lib/server/v03/private-watchlist-walk-forward';
	import { number, percent, pricePercent, type Locale } from '$lib/ui';
	import { cohortMessages, holdoutMessages, walkForwardMessages } from './messages';

	let {
		review,
		locale,
		stamp,
		settings
	}: {
		review: PrivateWatchlistWalkForwardView;
		locale: Locale;
		stamp: (value: string) => string;
		settings: {
			direction: 'all' | 'bull' | 'bear';
			scoreThreshold: number;
			costBps: number;
			slippageBps: number;
		};
	} = $props();
	let t = $derived(cohortMessages[locale]);
	let h = $derived(holdoutMessages[locale]);
	let w = $derived(walkForwardMessages[locale]);
	let plan = $derived(review.plan);
	let result = $derived(review.report);
	let validationFolds = $derived(
		result?.folds.filter(({ window }) => window.kind === 'validation')
	);
	let terminal = $derived(result?.folds.find(({ window }) => window.kind === 'terminal'));
	let folds = $derived(new Map(result?.folds.map((fold) => [fold.window.index, fold])));
	type Cohort = V03ProspectiveWalkForwardReport['validation'][number];

	const horizons = [1, 5, 20, 60];
	const evidence = [
		'sourceEvents',
		'verified',
		'unverifiedPublication',
		'unverifiedEntry',
		'outsideWindow'
	] as const;

	function windowLabel(kind: 'validation' | 'terminal', index: number) {
		return kind === 'terminal' ? w.terminal : w.validationWindow(number(index, locale));
	}

	function decisionCount(cohorts: readonly Cohort[]) {
		return cohorts.find(({ kind }) => kind === 'trigger')?.eventCount ?? null;
	}
</script>

{#snippet range(from: string, through: string)}
	<time datetime={from}>{from}</time> – <time datetime={through}>{through}</time>
{/snippet}

{#snippet metricTable(cohorts: readonly Cohort[], label: string)}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div class="table-wrap outcomes-table" role="region" aria-label={label} tabindex="0">
		<table class="table" aria-label={label}>
			<thead>
				<tr>
					<th scope="col">{t.horizon}</th>
					<th scope="col">{h.cohort}</th>
					<th scope="col">{h.decisions}</th>
					<th scope="col">{h.purged}</th>
					<th scope="col">{h.unverified}</th>
					<th scope="col">{h.completed}</th>
					<th scope="col">{t.pending}</th>
					<th scope="col">{t.missing}</th>
					<th scope="col">{t.unfilled}</th>
					<th scope="col">{t.censored}</th>
					<th scope="col">{h.coverage}</th>
					<th scope="col">{h.meanNet}</th>
					<th scope="col">{h.bench}</th>
				</tr>
			</thead>
			{#each horizons as sessions (sessions)}
				<tbody>
					{#each cohorts as cohort, index (cohort.kind)}
						{@const row = cohort.horizons.find((horizon) => horizon.sessions === sessions)}
						{#if row}
							<tr>
								{#if index === 0}
									<th scope="rowgroup" rowspan={cohorts.length}>{t.sessions(sessions)}</th>
								{/if}
								<th scope="row">{t.cohorts[cohort.kind]}</th>
								<td class="numeric">{number(row.decisionCount, locale)}</td>
								<td class="numeric">{number(row.purged, locale)}</td>
								<td class="numeric">{number(row.unverified, locale)}</td>
								<td class="numeric">{number(row.completed, locale)}</td>
								<td class="numeric">{number(row.pending, locale)}</td>
								<td class="numeric">{number(row.missing, locale)}</td>
								<td class="numeric">{number(row.unfilled, locale)}</td>
								<td class="numeric">{number(row.censored, locale)}</td>
								<td class="numeric">{percent(row.coverage, locale)}</td>
								<td class="numeric">{pricePercent(row.meanNetPct, locale, true)}</td>
								<td class="numeric">{pricePercent(row.meanNetBenchmarkExcessPct, locale, true)}</td>
							</tr>
						{/if}
					{/each}
				</tbody>
			{/each}
		</table>
	</div>
{/snippet}

<div class="panel-body walk-section">
	<h3>{w.inherited}</h3>
	<dl class="metrics">
		<div>
			<dt>{t.direction}</dt>
			<dd>{t.directions[settings.direction]}</dd>
		</div>
		<div>
			<dt>{t.scoreThreshold}</dt>
			<dd>{number(settings.scoreThreshold, locale, 2)}</dd>
		</div>
		<div>
			<dt>{t.cost}</dt>
			<dd>{number(settings.costBps, locale, 2)}</dd>
		</div>
		<div>
			<dt>{t.slippage}</dt>
			<dd>{number(settings.slippageBps, locale, 2)}</dd>
		</div>
		<div>
			<dt>{w.forwardCutoff}</dt>
			<dd><time datetime={plan.asOf}>{stamp(plan.asOf)}</time></dd>
		</div>
		<div>
			<dt>{w.leading}</dt>
			<dd>{number(plan.unusedLeadingSessions, locale)}</dd>
		</div>
	</dl>
	<p class="small muted">{w.rulesHint}</p>
</div>

<div class="panel-body walk-section">
	<h3 id="walk-forward-windows">{w.windows}</h3>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div class="table-wrap window-table" role="region" aria-label={w.windows} tabindex="0">
		<table class="table" aria-labelledby="walk-forward-windows">
			<thead>
				<tr>
					<th scope="col">{w.window}</th>
					<th scope="col">{w.training}</th>
					<th scope="col">{w.gapStart}</th>
					<th scope="col">{w.forward}</th>
					<th scope="col">{w.earlyCutoff}</th>
					{#if result}
						<th scope="col">{w.trainingDecisions}</th>
						<th scope="col">{w.forwardDecisions}</th>
					{/if}
				</tr>
			</thead>
			<tbody>
				{#each plan.windows as window (window.index)}
					{@const fold = folds.get(window.index)}
					<tr>
						<th scope="row">{windowLabel(window.kind, window.index)}</th>
						<td>{@render range(window.trainingFrom, window.trainingThrough)}</td>
						<td><time datetime={window.embargoFrom}>{window.embargoFrom}</time></td>
						<td>{@render range(window.forwardFrom, window.forwardThrough)}</td>
						<td
							><time datetime={window.trainingLabelsAsOf}>{stamp(window.trainingLabelsAsOf)}</time
							></td
						>
						{#if result}
							<td class="numeric">{number(fold ? decisionCount(fold.training) : null, locale)}</td>
							<td class="numeric">{number(fold ? decisionCount(fold.forward) : null, locale)}</td>
						{/if}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
	<p class="small muted">{w.cutoffHint}</p>
</div>

{#if result}
	<div class="panel-body walk-section">
		<h3>{h.issues}</h3>
		<dl class="metrics">
			{#each evidence as key (key)}
				<div>
					<dt>{h.evidence[key]}</dt>
					<dd>{number(result.evidence[key], locale)}</dd>
				</div>
			{/each}
		</dl>
	</div>
	<div class="panel-body walk-section">
		<h3>{w.validationAggregate}</h3>
		<p class="small muted">{w.validationHint}</p>
		{@render metricTable(result.validation, w.validationAggregate)}
		{#each validationFolds ?? [] as fold (fold.window.index)}
			{@const label = windowLabel(fold.window.kind, fold.window.index)}
			<details>
				<summary>{label}</summary>
				<div class="fold-results">
					<h4>{w.trainingResults}</h4>
					{@render metricTable(fold.training, `${label} · ${w.trainingResults}`)}
					<h4>{w.forwardResults}</h4>
					{@render metricTable(fold.forward, `${label} · ${w.forwardResults}`)}
				</div>
			</details>
		{/each}
	</div>
	{#if terminal}
		<div class="panel-body walk-section">
			<h3>{w.terminal}</h3>
			<p>{@render range(terminal.window.forwardFrom, terminal.window.forwardThrough)}</p>
			{@render metricTable(terminal.forward, w.terminal)}
			<details>
				<summary>{w.trainingResults}</summary>
				<div class="fold-results">
					{@render metricTable(terminal.training, `${w.terminal} · ${w.trainingResults}`)}
				</div>
			</details>
		</div>
	{/if}
{/if}

<details class="panel-body walk-section">
	<summary>{t.method}</summary>
	<dl class="metrics">
		<div>
			<dt>{w.planId}</dt>
			<dd><code>{review.id}</code></dd>
		</div>
		<div>
			<dt>{w.createdAt}</dt>
			<dd><time datetime={review.createdAt}>{stamp(review.createdAt)}</time></dd>
		</div>
		<div>
			<dt>{t.sourceHash}</dt>
			<dd><code>{review.sourceHash}</code></dd>
		</div>
		<div>
			<dt>{h.calendarHash}</dt>
			<dd><code>{review.calendarHash}</code></dd>
		</div>
		<div>
			<dt>{h.decisionBefore}</dt>
			<dd><time datetime={plan.decisionBefore}>{stamp(plan.decisionBefore)}</time></dd>
		</div>
	</dl>
</details>

<style>
	.walk-section {
		display: grid;
		min-width: 0;
		gap: 12px;
		border-top: 1px solid var(--border);
	}
	h3,
	h4,
	p {
		margin: 0;
	}
	.metrics {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 24px;
		margin: 0;
	}
	.metrics div {
		min-width: 0;
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.metrics dd {
		margin: 3px 0 0;
		font-weight: 650;
		overflow-wrap: anywhere;
	}
	.window-table .table {
		min-width: 46rem;
	}
	.outcomes-table .table {
		min-width: 65rem;
	}
	.fold-results {
		display: grid;
		gap: 8px;
	}
	summary {
		cursor: pointer;
		min-height: 36px;
	}
</style>
