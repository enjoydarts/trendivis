<script lang="ts">
	import type { PrivateWatchlistHoldouts } from '$lib/server/v03/private-watchlist-holdouts';
	import { number, percent, pricePercent, type Locale } from '$lib/ui';
	import { cohortMessages, holdoutMessages } from './messages';

	let {
		report,
		locale,
		stamp
	}: {
		report: NonNullable<Awaited<ReturnType<PrivateWatchlistHoldouts['get']>>>;
		locale: Locale;
		stamp: (value: string) => string;
	} = $props();
	let t = $derived(cohortMessages[locale]);
	let h = $derived(holdoutMessages[locale]);
	let evaluation = $derived(report.evaluation);
	const horizons = [1, 5, 20, 60];
	const evidence = [
		'sourceEvents',
		'verified',
		'unverifiedPublication',
		'unverifiedEntry',
		'outsideWindow'
	] as const;
</script>

<section class="panel" aria-labelledby="holdout-results">
	<div class="panel-head">
		<div>
			<h2 id="holdout-results">{h.results}</h2>
			<p class="muted small">{h.purgeHint}</p>
		</div>
	</div>
	<div class="panel-body evidence">
		<h3>{h.issues}</h3>
		<dl class="metrics">
			{#each evidence as key (key)}
				<div>
					<dt>{h.evidence[key]}</dt>
					<dd>{number(evaluation.evidence[key], locale)}</dd>
				</div>
			{/each}
		</dl>
		<dl class="metrics">
			<div>
				<dt>{h.decisionBefore}</dt>
				<dd>
					<time datetime={evaluation.decisionBefore}>{stamp(evaluation.decisionBefore)}</time>
				</dd>
			</div>
			<div>
				<dt>{h.gap}</dt>
				<dd>{number(evaluation.settings.embargoSessions, locale)}</dd>
			</div>
		</dl>
		{#if evaluation.embargoes.length}
			<div>
				<h3>{h.embargoes}</h3>
				<ul class="gaps">
					{#each evaluation.embargoes as gap (gap.before)}
						<li>
							<strong>{h.folds[gap.before]}</strong>
							<time datetime={gap.fromSession}>{gap.fromSession}</time> –
							<time datetime={gap.toSession}>{gap.toSession}</time>
							<span class="muted">{h.gapEvents} {number(gap.observationCount, locale)}</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	</div>
	{#each evaluation.folds as fold (fold.kind)}
		<section class="panel-body fold" aria-labelledby={`holdout-fold-${fold.kind}`}>
			<h3 id={`holdout-fold-${fold.kind}`}>{h.folds[fold.kind]}</h3>
			<dl class="metrics">
				<div>
					<dt>{h.decisionDates}</dt>
					<dd>
						<time datetime={fold.fromSession}>{fold.fromSession}</time> –
						<time datetime={fold.toSession}>{fold.toSession}</time>
					</dd>
				</div>
				<div>
					<dt>{h.labelAsOf}</dt>
					<dd><time datetime={fold.labelAsOf}>{stamp(fold.labelAsOf)}</time></dd>
				</div>
				<div>
					<dt>{h.decisions}</dt>
					<dd>{number(fold.observationCount, locale)}</dd>
				</div>
			</dl>
			<!-- Give keyboard users a focus target for the horizontal scroll area. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				class="table-wrap fold-table"
				role="region"
				aria-label={`${h.results} · ${h.folds[fold.kind]}`}
				tabindex="0"
			>
				<table class="table" aria-labelledby={`holdout-fold-${fold.kind}`}>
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
							{#each fold.cohorts as cohort, index (cohort.kind)}
								{@const row = cohort.horizons.find((horizon) => horizon.sessions === sessions)}
								{#if row}
									<tr>
										{#if index === 0}<th scope="rowgroup" rowspan={fold.cohorts.length}
												>{t.sessions(sessions)}</th
											>{/if}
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
										<td class="numeric"
											>{pricePercent(row.meanNetBenchmarkExcessPct, locale, true)}</td
										>
									</tr>
								{/if}
							{/each}
						</tbody>
					{/each}
				</table>
			</div>
		</section>
	{/each}
	<details class="panel-body provenance">
		<summary>{t.method}</summary>
		<dl class="metrics">
			<div>
				<dt>{t.sourceHash}</dt>
				<dd><code>{report.sourceHash}</code></dd>
			</div>
			<div>
				<dt>{h.calendarHash}</dt>
				<dd><code>{report.calendarHash}</code></dd>
			</div>
		</dl>
	</details>
</section>

<style>
	.evidence,
	.fold {
		display: grid;
		min-width: 0;
		gap: 12px;
	}
	.fold,
	.provenance {
		border-top: 1px solid var(--border);
	}
	h3 {
		margin: 0;
	}
	.metrics {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 24px;
		margin: 0;
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.metrics dd {
		margin: 3px 0 0;
		font-weight: 650;
		font-variant-numeric: tabular-nums;
		overflow-wrap: anywhere;
	}
	.gaps {
		margin-block: 6px 0;
		padding-inline-start: 20px;
	}
	.gaps li + li {
		margin-top: 4px;
	}
	.fold-table {
		max-width: 100%;
		overflow-x: auto;
	}
	.fold-table table {
		min-width: 65rem;
	}
	.fold-table :is(th, td) {
		padding: 7px 9px;
	}
	.provenance summary {
		cursor: pointer;
		margin-bottom: 10px;
	}
</style>
