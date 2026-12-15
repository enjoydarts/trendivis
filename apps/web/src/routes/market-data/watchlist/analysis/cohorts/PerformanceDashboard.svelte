<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { strategyLabels } from '$lib/analysis-messages';
	import { number, percent } from '$lib/ui';
	import { cohortMessages } from './messages';
	import { performanceMessages } from './performance-messages';
	import type { PageProps } from './$types';

	let { data }: Pick<PageProps, 'data'> = $props();
	let locale = $derived(data.locale);
	let t = $derived(performanceMessages[locale]);
	let shared = $derived(cohortMessages[locale]);
	let view = $derived(data.performance);
	let rule = $derived(view?.strategy ?? '');
	let horizon = $derived(view?.horizon ?? 1);
	let context = $derived({
		report: data.report?.id,
		holdout: data.holdout?.id,
		holdoutBefore: data.holdoutBefore,
		walkForward: data.walkForwardId
	});
	let hasEvents = $derived(
		view?.cohorts.some(({ kind, eventCount }) => reviewable(kind) && eventCount > 0) ?? false
	);
	let hasCompleted = $derived(
		view?.cohorts.some(({ kind, outcome }) => reviewable(kind) && outcome.completed > 0) ?? false
	);
	let returnFormatter = $derived(
		new Intl.NumberFormat(locale, {
			style: 'percent',
			maximumFractionDigits: 2,
			signDisplay: 'exceptZero'
		})
	);
	let distribution = $derived(
		view?.cohorts.flatMap(({ kind, outcome }) => {
			const { p25NetPct: low, medianNetPct: middle, p75NetPct: high } = outcome;
			return reviewable(kind) && low !== null && middle !== null && high !== null
				? [{ kind, low, middle, high }]
				: [];
		}) ?? []
	);
	let returnScale = $derived(scale(distribution.flatMap(({ low, high }) => [low, high])));
	let monthlyScale = $derived(
		scale(
			view?.months.flatMap(({ cohorts }) =>
				cohorts
					.filter(({ kind }) => reviewable(kind))
					.flatMap(({ meanNetPct, meanNetBenchmarkExcessPct }) => [
						meanNetPct,
						meanNetBenchmarkExcessPct
					])
			) ?? []
		)
	);
	let months = $derived.by(() => {
		const observed = view?.months;
		const settings = data.report?.settings;
		if (!observed?.length || !settings) return [];
		let next = monthIndex(settings.from.slice(0, 7));
		const last = monthIndex(settings.to.slice(0, 7));
		const rows = observed.flatMap((entry) => {
			const current = monthIndex(entry.month);
			const row = { key: entry.month, from: entry.month, through: entry.month, entry };
			const preceding = next;
			next = current + 1;
			return preceding < current ? [monthGap(preceding, current - 1), row] : [row];
		});
		if (next <= last) rows.push(monthGap(next, last));
		return rows;
	});
	const horizons = [1, 5, 20, 60];
	const route = '/market-data/watchlist/analysis/cohorts';

	function strategyLabel(strategy: string) {
		const labels = strategyLabels[locale];
		return Object.hasOwn(labels, strategy) ? labels[strategy as keyof typeof labels] : strategy;
	}

	function returnText(value: number | null) {
		return value === null ? '—' : returnFormatter.format(value / 100);
	}

	function reviewable(kind: keyof typeof t.cohortLabels) {
		return (
			(data.mode !== 'private' || kind !== 'trigger_score_ai') &&
			(kind !== 'trigger_score_ai' || view?.reviewAvailable === true)
		);
	}

	function scale(values: readonly (number | null)[]) {
		const available = values.filter((value): value is number => value !== null);
		const min = Math.min(0, ...available);
		const max = Math.max(0, ...available);
		if (min === max) return { min: -1, max: 1 };
		return { min, max };
	}

	function position(value: number, { min, max }: ReturnType<typeof scale>) {
		return ((value - min) / (max - min)) * 100;
	}

	function monthIndex(value: string) {
		const [year, month] = value.split('-').map(Number);
		return year * 12 + month - 1;
	}

	function monthName(index: number) {
		return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
	}
	function monthGap(first: number, last: number) {
		return { key: `gap-${first}`, from: monthName(first), through: monthName(last), entry: null };
	}
</script>

{#snippet preservedContext()}
	{#each Object.entries(context) as [name, value] (name)}
		{#if value}<input type="hidden" {name} {value} />{/if}
	{/each}
{/snippet}

{#snippet monthValue(value: number | null, benchmark = false)}
	<span>{returnText(value)}</span>
	{#if value !== null}
		{@const zero = position(0, monthlyScale)}
		{@const point = position(value, monthlyScale)}
		<div
			class="monthly-meter"
			class:benchmark
			aria-hidden="true"
			style:--zero={`${zero}%`}
			style:--bar-start={`${Math.min(zero, point)}%`}
			style:--bar-width={`${Math.abs(zero - point)}%`}
		>
			<span></span>
		</div>
	{/if}
{/snippet}

<section class="panel performance" id="performance" aria-labelledby="performance-title">
	<div class="panel-head"><h2 id="performance-title">{t.title}</h2></div>
	<div class="panel-body performance-overview">
		<p>{t.description}</p>
		{#if data.performanceError === 'invalid_filter'}
			<p class="negative" role="alert">{t.invalidFilter}</p>
		{:else if data.performanceError === 'unavailable'}
			<p class="negative" role="alert">{t.unavailable}</p>
			<form method="get" action={resolve(`${route}#performance`)} class="performance-filters">
				{@render preservedContext()}
				{#each ['performanceRule', 'performanceHorizon'] as name (name)}
					{@const value = page.url.searchParams.get(name)}
					{#if value !== null}<input type="hidden" {name} {value} />{/if}
				{/each}
				<button class="button" type="submit">{t.retry}</button>
			</form>
		{/if}
		{#if view}
			<form method="get" action={resolve(`${route}#performance`)} class="performance-filters">
				{@render preservedContext()}
				<div class="performance-field">
					<label for="performance-rule">{t.rule}</label>
					<select id="performance-rule" name="performanceRule" bind:value={rule}>
						<option value="">{t.allRules}</option>
						{#each view.strategies as strategy (strategy)}
							<option value={strategy}>{strategyLabel(strategy)}</option>
						{/each}
					</select>
				</div>
				<div class="performance-field">
					<label for="performance-horizon">{t.horizon}</label>
					<select id="performance-horizon" name="performanceHorizon" bind:value={horizon}>
						{#each horizons as sessions (sessions)}
							<option value={sessions}>{shared.sessions(sessions)}</option>
						{/each}
					</select>
				</div>
				<button class="button" type="submit">{t.apply}</button>
			</form>
			{#if data.mode !== 'private' && !view.reviewAvailable}
				<p class="muted">{t.incompleteReview} {t.legacy}</p>
			{/if}
			{#if !hasEvents}<p class="muted">{t.noEvents}</p>{/if}
		{/if}
	</div>

	{#if view && hasEvents}
		<div class="panel-body performance-section">
			<h3 id="performance-distribution">{t.distribution}</h3>
			{#if hasCompleted}
				<p class="small muted">{t.distributionLegend}</p>
				<div class="intervals" aria-hidden="true">
					{#each distribution as { kind, low, middle, high } (kind)}
						<div class="interval-row">
							<span>{t.cohortLabels[kind]}</span>
							<div
								class="interval-track"
								style:--zero={`${position(0, returnScale)}%`}
								style:--low={`${position(low, returnScale)}%`}
								style:--mid={`${position(middle, returnScale)}%`}
								style:--high={`${position(high, returnScale)}%`}
							>
								<span></span>
							</div>
						</div>
					{/each}
					<div class="interval-axis">
						<span>{returnText(returnScale.min)}</span>
						<span>{returnText(returnScale.max)}</span>
					</div>
				</div>
			{:else}
				<p class="muted">{t.noCompleted}</p>
			{/if}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				class="table-wrap distribution-table"
				role="region"
				aria-labelledby="performance-distribution"
				tabindex="0"
			>
				<table class="table" aria-labelledby="performance-distribution">
					<thead>
						<tr>
							<th scope="col">{t.cohort}</th>
							<th scope="col">{t.events}</th>
							<th scope="col">{t.completed}</th>
							<th scope="col">{t.pending}</th>
							<th scope="col">{t.missing}</th>
							<th scope="col">{t.censored}</th>
							<th scope="col">{t.unfilled}</th>
							<th scope="col">{t.coverage}</th>
							<th scope="col">{t.quartileLow}</th>
							<th scope="col">{t.median}</th>
							<th scope="col">{t.quartileHigh}</th>
							<th scope="col">{t.mean}</th>
							<th scope="col">{t.topixExcess}</th>
							<th scope="col">{t.topixCount}</th>
						</tr>
					</thead>
					<tbody>
						{#each view.cohorts.filter( ({ kind }) => reviewable(kind) ) as { kind, eventCount, outcome } (kind)}
							<tr>
								<th scope="row">{t.cohortLabels[kind]}</th>
								{#if reviewable(kind)}
									<td class="numeric">{number(eventCount, locale)}</td>
									<td class="numeric">{number(outcome.completed, locale)}</td>
									<td class="numeric">{number(outcome.pending, locale)}</td>
									<td class="numeric">{number(outcome.missing, locale)}</td>
									<td class="numeric">{number(outcome.censored, locale)}</td>
									<td class="numeric">{number(outcome.unfilled, locale)}</td>
									<td class="numeric">{percent(outcome.coverage, locale)}</td>
									<td class="numeric">{returnText(outcome.p25NetPct)}</td>
									<td class="numeric">{returnText(outcome.medianNetPct)}</td>
									<td class="numeric">{returnText(outcome.p75NetPct)}</td>
									<td class="numeric">{returnText(outcome.meanNetPct)}</td>
									<td class="numeric">{returnText(outcome.meanNetBenchmarkExcessPct)}</td>
									<td class="numeric">{number(outcome.benchmarkCount, locale)}</td>
								{/if}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</div>

		<div class="panel-body performance-section">
			<h3 id="performance-months">{t.monthly}</h3>
			{#if months.length}
				<p class="small muted">{t.monthlyBasis} {t.monthlyChart}</p>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					class="table-wrap monthly-table"
					role="region"
					aria-labelledby="performance-months"
					tabindex="0"
				>
					<table class="table" aria-labelledby="performance-months">
						<thead>
							<tr>
								<th scope="col">{t.month}</th>
								<th scope="col">{t.cohort}</th>
								<th scope="col">{t.mean}</th>
								<th scope="col">{t.monthCount}</th>
								<th scope="col">{t.topixExcess}</th>
								<th scope="col">{t.topixCount}</th>
							</tr>
						</thead>
						{#each months as { key, from, through, entry } (key)}
							<tbody>
								{#if entry}
									{@const cohorts = entry.cohorts.filter(({ kind }) => reviewable(kind))}
									{#each cohorts as cohort, index (cohort.kind)}
										<tr>
											{#if index === 0}
												<th scope="rowgroup" rowspan={cohorts.length}>
													<time datetime={from}>{from}</time>
												</th>
											{/if}
											<th scope="row">{t.cohortLabels[cohort.kind]}</th>
											<td class="numeric">{@render monthValue(cohort.meanNetPct)}</td>
											<td class="numeric">{number(cohort.completed, locale)}</td>
											<td class="numeric"
												>{@render monthValue(cohort.meanNetBenchmarkExcessPct, true)}</td
											>
											<td class="numeric">{number(cohort.benchmarkCount, locale)}</td>
										</tr>
									{/each}
								{:else}
									<tr>
										<th scope="row">
											<time datetime={from}>{from}</time>
											{#if through !== from}– <time datetime={through}>{through}</time>{/if}
										</th>
										<td colspan="5" class="muted">{t.gap}</td>
									</tr>
								{/if}
							</tbody>
						{/each}
					</table>
				</div>
			{:else}
				<p class="muted">{t.noMonths}</p>
			{/if}
		</div>
	{/if}
</section>

<style>
	.performance-overview,
	.performance-section {
		display: grid;
		min-width: 0;
		gap: 12px;
	}
	.performance-section {
		border-top: 1px solid var(--border);
	}
	p,
	h3 {
		margin: 0;
	}
	.performance-filters {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px 12px;
	}
	.performance-field {
		display: grid;
		min-width: 0;
		gap: 4px;
	}
	select {
		min-height: 44px;
		max-width: 100%;
		padding-inline: 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
	}
	.intervals {
		display: grid;
		gap: 9px;
		padding: 12px 14px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--panel-raised);
	}
	.interval-row {
		display: grid;
		grid-template-columns: minmax(9rem, 1fr) minmax(0, 2fr);
		align-items: center;
		gap: 8px 16px;
	}
	.interval-track,
	.monthly-meter {
		position: relative;
		min-height: 20px;
		margin-inline: 5px;
	}
	.interval-track::before,
	.monthly-meter::before {
		position: absolute;
		inset-block: 0;
		inset-inline-start: var(--zero);
		border-inline-start: 1px dashed var(--muted);
		content: '';
	}
	.interval-track span,
	.monthly-meter span {
		position: absolute;
		inset-block-start: 50%;
		height: 4px;
		border-radius: 2px;
		background: var(--chart-c);
		transform: translateY(-50%);
	}
	.interval-track span {
		inset-inline-start: var(--low);
		width: calc(var(--high) - var(--low));
	}
	.interval-track::after {
		position: absolute;
		inset-block-start: 50%;
		inset-inline-start: var(--mid);
		width: 10px;
		height: 10px;
		border-radius: 50%;
		background: var(--text);
		transform: translate(-50%, -50%);
		content: '';
	}
	.interval-axis {
		display: flex;
		justify-content: space-between;
		padding-inline-start: calc((100% + 16px) / 3);
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
	.monthly-meter {
		inline-size: 6rem;
		min-height: 13px;
		margin-block: 2px;
	}
	.monthly-meter span {
		inset-inline-start: var(--bar-start);
		width: var(--bar-width);
	}
	.monthly-meter.benchmark span {
		background: var(--chart-a);
	}
	.distribution-table .table {
		min-width: 74rem;
	}
	.monthly-table .table {
		min-width: 49rem;
	}
	@media (max-width: 620px) {
		.interval-row {
			grid-template-columns: minmax(0, 1fr);
			gap: 4px;
		}
		.interval-axis {
			padding-inline-start: 0;
		}
	}
</style>
