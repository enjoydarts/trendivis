<script lang="ts">
	import { analysisMessages, holdoutMessages } from '$lib/analysis-messages';
	import type { FixtureBacktest } from '$lib/server/v03/backtest';
	import { localDateTime, messages, number, percent, pricePercent, type Locale } from '$lib/ui';

	let {
		holdout,
		locale,
		timeZone
	}: {
		holdout: NonNullable<FixtureBacktest['report']['holdout']>;
		locale: Locale;
		timeZone: string;
	} = $props();
	let h = $derived(holdoutMessages[locale]);
	let a = $derived(analysisMessages[locale]);
	let t = $derived(messages[locale]);
	const horizons = [1, 5, 20, 60];
</script>

<section class="panel-body holdout" aria-labelledby="holdout-result-title">
	<div>
		<h3 id="holdout-result-title">{h.results}</h3>
		<p class="muted small">{h.purgeHint}</p>
	</div>
	<dl class="summary">
		<div>
			<dt>{h.embargo}</dt>
			<dd>{number(holdout.settings.embargoSessions, locale)}</dd>
		</div>
		<div>
			<dt>{h.score}</dt>
			<dd>{number(holdout.scoreThreshold, locale, 2)}</dd>
		</div>
		<div>
			<dt>{a.transactionCost}</dt>
			<dd>{number(holdout.costBps, locale, 2)}</dd>
		</div>
		<div>
			<dt>{a.slippage}</dt>
			<dd>{number(holdout.slippageBps, locale, 2)}</dd>
		</div>
	</dl>

	{#if holdout.embargoes.length}
		<div class="gaps">
			<h4>{h.embargoes}</h4>
			<ul>
				{#each holdout.embargoes as gap (gap.before)}
					<li>
						<strong>{h.folds[gap.before]}</strong>
						<time datetime={gap.fromSession}>{gap.fromSession}</time> –
						<time datetime={gap.toSession}>{gap.toSession}</time>
						<span class="muted">{h.gapSignals}</span>
						{number(gap.observationCount, locale)}
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#each holdout.folds as fold (fold.kind)}
		<section class="fold" aria-labelledby={`holdout-${fold.kind}`}>
			<h4 id={`holdout-${fold.kind}`}>{h.folds[fold.kind]}</h4>
			<dl class="summary">
				<div>
					<dt>{h.range}</dt>
					<dd>
						<time datetime={fold.fromSession}>{fold.fromSession}</time> –
						<time datetime={fold.toSession}>{fold.toSession}</time>
					</dd>
				</div>
				<div>
					<dt>{h.labelAsOf}</dt>
					<dd>
						<time datetime={fold.labelAsOf}>{localDateTime(fold.labelAsOf, timeZone, locale)}</time>
					</dd>
				</div>
				<div>
					<dt>{h.decisions}</dt>
					<dd>{number(fold.observationCount, locale)}</dd>
				</div>
			</dl>
			<!-- Keyboard users can scroll this labelled table container. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				class="table-wrap holdout-table"
				role="region"
				aria-label={`${h.results} · ${h.folds[fold.kind]}`}
				tabindex="0"
			>
				<table class="table" aria-labelledby={`holdout-${fold.kind}`}>
					<thead>
						<tr>
							<th scope="col">{t.horizon}</th>
							<th scope="col">{a.backtestCohorts}</th>
							<th scope="col">{h.decisions}</th>
							<th scope="col">{h.purged}</th>
							<th scope="col">{h.completed}</th>
							<th scope="col">{h.pending}</th>
							<th scope="col">{t.missing}</th>
							<th scope="col">{a.unfilled}</th>
							<th scope="col">{t.censored}</th>
							<th scope="col">{t.coverage}</th>
							<th scope="col">{a.meanNetReturn}</th>
						</tr>
					</thead>
					{#each horizons as days (days)}
						<tbody>
							{#each fold.cohorts as cohort, i (cohort.kind)}
								{@const row = cohort.horizons.find(({ horizon }) => horizon === days)}
								{#if row}
									<tr>
										{#if i === 0}
											<th scope="rowgroup" rowspan={fold.cohorts.length}
												>{number(days, locale)} {t.sessions}</th
											>
										{/if}
										<th scope="row">{h[cohort.kind]}</th>
										<td class="numeric">{number(row.decisionCount, locale)}</td>
										<td class="numeric">{number(row.purged, locale)}</td>
										<td class="numeric">{number(row.count, locale)}</td>
										<td class="numeric">{number(row.pending, locale)}</td>
										<td class="numeric">{number(row.missing, locale)}</td>
										<td class="numeric">{number(row.unfilled, locale)}</td>
										<td class="numeric">{number(row.censored, locale)}</td>
										<td class="numeric">{percent(row.coverage, locale)}</td>
										<td class="numeric">{pricePercent(row.meanPct, locale, true)}</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					{/each}
				</table>
			</div>
		</section>
	{/each}
</section>

<style>
	.holdout,
	.fold,
	.gaps {
		display: grid;
		min-width: 0;
		gap: 12px;
	}
	.holdout {
		gap: 20px;
		border-top: 1px solid var(--border);
	}
	h3,
	h4 {
		margin: 0;
	}
	p {
		margin: 5px 0 0;
	}
	.summary {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 24px;
		margin: 0;
	}
	.summary dt {
		color: var(--muted);
		font-size: 12px;
	}
	.summary dd {
		margin: 3px 0 0;
		font-variant-numeric: tabular-nums;
		font-weight: 650;
	}
	.gaps ul {
		display: grid;
		gap: 6px;
		margin: 0;
		padding-inline-start: 20px;
	}
	.holdout-table {
		max-width: 100%;
		overflow-x: auto;
	}
	.holdout-table table {
		min-width: 54rem;
	}
	.holdout-table :is(th, td) {
		padding: 7px 9px;
	}
</style>
