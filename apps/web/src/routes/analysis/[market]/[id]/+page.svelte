<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { instrumentName } from '@trendivis/providers/names';
	import { analysisMessages, feedbackKey, strategyLabels } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import { localDateTime, messages, number, pricePercent } from '$lib/ui';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(page.data.locale);
	let t = $derived(messages[locale]);
	let a = $derived(analysisMessages[locale]);
	let candidate = $derived(data.analysis.candidate);
	let snapshot = $derived(data.analysis.snapshot);
	let timezone = $derived(data.instrument.timezone);
	let evidenceValues = $derived(new Map(data.evidence.map(({ id, value }) => [id, value])));
	let marketHref = $derived(
		`/analysis?${new URLSearchParams({ market: data.market, session: data.run.sessionDate })}` as const
	);
	let groups = $derived({
		trend: locale === 'ja' ? 'トレンド' : 'Trend',
		momentum: locale === 'ja' ? 'モメンタム' : 'Momentum',
		volume: t.volume,
		structure: locale === 'ja' ? '価格構造' : 'Price structure',
		relative: locale === 'ja' ? '相対強度' : 'Relative strength'
	});
	const directions = ['bull', 'bear'] as const;

	function strategyLabel(id: string) {
		const labels: Readonly<Record<string, string>> = strategyLabels[locale];
		return labels[id] ?? id;
	}
</script>

<svelte:head><title>{data.instrument.symbol} · {a.detail} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve(marketHref)}
	><Icon name="back" size={15} />{a.rankings}</a
>
<div class="research-page-header page-heading">
	<div>
		<div class="instrument-heading">
			<h1>{data.instrument.symbol}</h1>
			{#if candidate}
				<span
					class={[
						'direction',
						candidate.direction === 'bull'
							? 'positive'
							: candidate.direction === 'bear'
								? 'negative'
								: 'muted'
					]}
				>
					{candidate.direction === 'bull'
						? t.bullish
						: candidate.direction === 'bear'
							? t.bearish
							: a.conflict}
				</span>
			{/if}
		</div>
		<p>{instrumentName(data.instrument, locale)} · {t[data.market]} · {data.instrument.currency}</p>
	</div>
	<dl class="as-of">
		<div>
			<dt>{t.session}</dt>
			<dd class="numeric">{data.run.sessionDate}</dd>
		</div>
		<div>
			<dt>{t.asOf}</dt>
			<dd>
				<time datetime={data.run.inputCutoffAt}
					>{localDateTime(data.run.inputCutoffAt, timezone, locale)}</time
				>
			</dd>
		</div>
	</dl>
</div>

<PriceChart
	daily={data.daily}
	weekly={data.weekly}
	session={data.run.sessionDate}
	currency={data.instrument.currency}
	{locale}
/>

<div class="panel-stack">
	<div class="data-layout">
		<div class="panel-stack">
			<section class="panel">
				<div class="panel-head">
					<div>
						<h2 class="research-section-title">{a.technical}</h2>
						<p class="small muted">{t.scoreHint}</p>
					</div>
					<span class="small muted numeric">{data.run.strategyVersion}</span>
				</div>
				<div class="panel-body">
					<dl class="metrics">
						<div>
							<dt>{t.score}</dt>
							<dd>{number(candidate?.score ?? null, locale, 1)}</dd>
						</div>
						<div>
							<dt>{a.grade}</dt>
							<dd>{candidate?.grade ?? '—'}</dd>
						</div>
						<div>
							<dt>{a.turnover}</dt>
							<dd>
								{number(data.analysis.eligibility.median_turnover, locale, 1)}
								{data.instrument.currency}
							</dd>
						</div>
					</dl>
					{#if data.analysis.eligibility.reason}
						<p class="small muted">{t.excluded} · {data.analysis.eligibility.reason}</p>
					{/if}
				</div>
				<div class="table-wrap">
					<table class="table">
						<thead
							><tr
								><th scope="col">{a.scoreGroups}</th><th scope="col">{t.bullish}</th><th scope="col"
									>{t.bearish}</th
								></tr
							></thead
						>
						<tbody>
							{#each Object.entries(groups) as [group, label] (group)}
								<tr>
									<th scope="row">{label}</th>
									{#each directions as direction (direction)}
										<td class="numeric"
											>{number(
												data.analysis.scores[direction].groups?.[group as keyof typeof groups] ??
													null,
												locale,
												2
											)}</td
										>
									{/each}
								</tr>
							{/each}
							<tr>
								<th scope="row">{a.penalty}</th>
								{#each directions as direction (direction)}<td class="numeric"
										>{number(data.analysis.scores[direction].penalty, locale, 2)}</td
									>{/each}
							</tr>
						</tbody>
					</table>
				</div>
			</section>

			<section class="panel">
				<div class="panel-head"><h2 class="research-section-title">{a.events}</h2></div>
				{#if data.events.length}
					<div class="table-wrap">
						<table class="table">
							<thead
								><tr
									><th scope="col">{a.strategies}</th><th scope="col">{t.direction}</th><th
										scope="col">{a.eventDate}</th
									><th scope="col">{a.observedAt}</th></tr
								></thead
							>
							<tbody>
								{#each data.events as event (event.event_id)}
									<tr>
										<td>{strategyLabel(event.strategy_id)}</td>
										<td class={event.direction === 'bull' ? 'positive' : 'negative'}
											>{event.direction === 'bull' ? t.bullish : t.bearish}</td
										>
										<td class="numeric">{event.event_date}</td>
										<td class="numeric">
											{#if event.observed_at}
												<time datetime={event.observed_at}
													>{localDateTime(event.observed_at, timezone, locale)}</time
												>
											{:else}{event.observed_date}{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{:else}<p class="empty">{a.noEvents}</p>{/if}
			</section>
		</div>

		<section class="panel">
			<div class="panel-head">
				<div>
					<h2 class="research-section-title">{a.simulatedResearch}</h2>
					<p class="small muted">{a.fixtureReviewHint}</p>
				</div>
			</div>
			<div class="panel-body research">
				{#if form?.error}<p class="negative small" role="alert">
						{a[feedbackKey(form.error, 'runError')]}
					</p>{/if}
				{#if data.research?.output}
					{@const review = data.research}
					{@const output = data.research.output}
					<h3>{output.assessment === 'mixed' ? a.mixed : a.insufficientEvidence}</h3>
					<dl class="review-meta muted small">
						<div>
							<dt>{a.model}</dt>
							<dd class="numeric">{review.modelId}</dd>
						</div>
						<div>
							<dt>{a.prompt}</dt>
							<dd class="numeric">{review.promptVersion}</dd>
						</div>
						{#if review.availableAt}
							<div>
								<dt>{a.availableAt}</dt>
								<dd>
									<time datetime={review.availableAt}
										>{localDateTime(review.availableAt, timezone, locale)}</time
									>
								</dd>
							</div>
						{/if}
					</dl>
					{#if output.claims.length}
						<ul class="claims">
							{#each output.claims as claim, index (index)}
								<li>
									<p>
										<b>{claim.kind === 'fact' ? a.fact : a.inference}</b> · {claim.textKey ===
										'observed_feature'
											? a.observedFeature
											: a.directionUncertain}
									</p>
									<ul class="small muted">
										{#each claim.evidenceIds as id (id)}
											<li>
												<code>{id}</code>
												<b class="numeric">{number(evidenceValues.get(id) ?? null, locale, 3)}</b>
											</li>
										{/each}
									</ul>
								</li>
							{/each}
						</ul>
					{/if}
				{:else}
					<p class="small muted">
						{data.research?.status === 'reserved'
							? a.reserved
							: data.research?.status === 'failed'
								? a.runFailed
								: candidate?.research_eligible
									? a.noReview
									: a.reviewUnavailable}
					</p>
					{#if candidate?.research_eligible && data.research?.status !== 'reserved'}
						<form
							method="POST"
							action={'?/review&' + new URLSearchParams({ run: data.run.runKey })}
						>
							<input type="hidden" name="run" value={data.run.runKey} />
							<button class="button">{a.runReview}</button>
						</form>
					{/if}
				{/if}
			</div>
		</section>
	</div>

	<section class="panel">
		<div class="panel-head"><h2 class="research-section-title">{a.eventsInTest}</h2></div>
		{#if data.outcomes.length}
			<div class="table-wrap">
				<table class="table">
					<thead
						><tr>
							<th scope="col">{a.eventDate}</th><th scope="col">{a.strategies}</th><th scope="col"
								>{t.horizon}</th
							>
							<th scope="col">{t.result}</th><th scope="col">{t.entry}</th><th scope="col"
								>{t.exit}</th
							><th scope="col">{a.netReturn}</th>
						</tr></thead
					>
					<tbody>
						{#each data.outcomes as outcome (outcome.eventId + ':' + outcome.horizon)}
							<tr>
								<td class="numeric">{outcome.eventDate}</td><td
									>{strategyLabel(outcome.strategyId)}</td
								><td class="numeric">{outcome.horizon}</td>
								<td>{outcome.status === 'unfilled' ? a.unfilled : t[outcome.status]}</td><td
									class="numeric">{outcome.entrySession ?? '—'}</td
								><td class="numeric">{outcome.exitSession ?? '—'}</td>
								<td class="numeric"
									>{pricePercent(outcome.netDirectionalReturnPct, locale, true)}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}<p class="empty">{a.noOutcomes}</p>{/if}
	</section>

	{#if snapshot}
		<section class="panel">
			<div class="panel-head">
				<h2 class="research-section-title">{a.snapshot}</h2>
				<span class="small muted numeric">{snapshot.feature_version}</span>
			</div>
			<details class="panel-body">
				<summary
					>{t.evidenceDetails}
					<span class="muted small">· {Object.keys(snapshot.features).length}</span></summary
				>
				<dl class="features">
					{#each Object.entries(snapshot.features) as [feature, value] (feature)}
						<div>
							<dt><code>{feature}</code></dt>
							<dd class="numeric">{number(value, locale, 3)}</dd>
							{#if value === null && snapshot.unavailable_reasons[feature]}
								<dd class="small muted">{snapshot.unavailable_reasons[feature]}</dd>
							{/if}
						</div>
					{/each}
				</dl>
			</details>
		</section>
	{/if}
</div>

<style>
	.breadcrumb,
	.instrument-heading {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.breadcrumb {
		min-height: 44px;
		width: fit-content;
	}
	.as-of,
	.review-meta {
		margin: 0;
		display: grid;
		gap: 6px;
	}
	.as-of div,
	.review-meta div {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 8px;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 0;
	}
	.as-of dd {
		font-size: 13px;
	}
	.metrics {
		display: flex;
		flex-wrap: wrap;
		gap: 14px 24px;
		margin: 0;
	}
	.metrics dd {
		margin-top: 3px;
		font-family: var(--mono);
		font-weight: 700;
	}
	.research {
		display: grid;
		gap: 10px;
	}
	.claims {
		display: grid;
		gap: 8px;
		margin: 0;
		padding-inline-start: 17px;
		font-size: 13px;
	}
	.claims ul {
		padding-inline-start: 14px;
		margin: 3px 0 0;
		overflow-wrap: anywhere;
	}
	summary {
		cursor: pointer;
		font-size: 13px;
		font-weight: 650;
		min-height: 44px;
		align-content: center;
	}
	.features {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
		gap: 12px;
	}
	.features div {
		display: grid;
		gap: 4px;
		overflow-wrap: anywhere;
	}
	@media (max-width: 520px) {
		.page-heading {
			flex-wrap: wrap;
			gap: 8px;
		}
	}
</style>
