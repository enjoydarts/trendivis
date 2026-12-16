<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { number, percent } from '$lib/ui';
	import HoldoutResults from './HoldoutResults.svelte';
	import PerformanceDashboard from './PerformanceDashboard.svelte';
	import WalkForwardResults from './WalkForwardResults.svelte';
	import { cohortMessages, holdoutMessages, walkForwardMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(cohortMessages[locale]);
	let h = $derived(holdoutMessages[locale]);
	let wf = $derived(walkForwardMessages[locale]);
	let compareForm = $derived(form && 'values' in form ? form : null);
	let holdoutForm = $derived(form && 'holdoutValues' in form ? form : null);
	let holdoutValues = $derived(holdoutForm?.holdoutValues);
	let values = $derived(compareForm?.values ?? data.values);
	let report = $derived(data.report);
	let privateData = $derived(data.mode === 'private');
	let walkForward = $derived(data.walkForward);
	let walkForwardCode = $derived(form?.walkForwardCode);
	let walkForwardError = $derived(
		walkForwardCode === 'private_walk_forward_range'
			? wf.shortRange
			: walkForwardCode === 'private_walk_forward_legacy_source'
				? wf.legacySource
				: walkForwardCode === 'unavailable' || data.walkForwardUnavailable
					? wf.unavailable
					: null
	);
	let holdout = $derived(data.holdout);
	let validationFrom = $derived(
		holdoutValues?.validationFrom ?? holdout?.evaluation.settings.validationFrom ?? ''
	);
	let testFrom = $derived(holdoutValues?.testFrom ?? holdout?.evaluation.settings.testFrom ?? '');
	let gap = $derived(
		numberInputValue(
			holdoutValues?.embargoSessions,
			holdout?.evaluation.settings.embargoSessions ?? 2
		)
	);
	const route = '/market-data/watchlist/analysis/cohorts';
	const horizons = [1, 5, 20, 60] as const;
	const allKinds = ['trigger', 'trigger_score', 'trigger_score_ai'] as const;
	const offlineMockReasons = [
		'timelySupportive',
		'timelyOther',
		'late',
		'unverifiedEntry',
		'noVerifiedReview'
	] as const;

	let cohortKinds = $derived(privateData ? allKinds.slice(0, 2) : allKinds);
	let cohorts = $derived(
		cohortKinds.flatMap((kind) => {
			const cohort = report?.cohorts.find((item) => item.kind === kind);
			return cohort ? [cohort] : [];
		})
	);
	let hasAi = $derived(cohorts.some((cohort) => cohort.kind === 'trigger_score_ai'));

	type Report = NonNullable<typeof data.report>;
	type Horizon = Report['cohorts'][number]['horizons'][number];

	let dateFormatter = $derived(
		new Intl.DateTimeFormat(locale, {
			timeZone: 'Asia/Tokyo',
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23'
		})
	);
	let returnFormatter = $derived(
		new Intl.NumberFormat(locale, {
			style: 'percent',
			maximumFractionDigits: 2,
			signDisplay: 'exceptZero'
		})
	);

	function stamp(iso: string) {
		return dateFormatter.format(new Date(iso));
	}

	function points(value: number | null) {
		return value === null ? '—' : returnFormatter.format(value / 100);
	}

	function numberInputValue(submitted: string | undefined, fallback: number) {
		if (submitted === undefined) return fallback;
		const value = Number(submitted);
		return submitted !== '' && Number.isFinite(value) ? value : undefined;
	}

	function holdoutLink(parentId: string, childId?: string, before?: string, anchor = 'holdout') {
		const params = new URLSearchParams({ report: parentId });
		if (childId) params.set('holdout', childId);
		if (before) params.set('holdoutBefore', before);
		if (data.walkForwardId) params.set('walkForward', data.walkForwardId);
		return `${route}?${params}#${anchor}` as const;
	}

	function walkForwardContext(parentId: string, planId?: string) {
		const params = new URLSearchParams({ report: parentId });
		if (data.holdout) params.set('holdout', data.holdout.id);
		if (data.holdoutBefore) params.set('holdoutBefore', data.holdoutBefore);
		if (planId) params.set('walkForward', planId);
		return params;
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/watchlist/analysis')}>
	<Icon name="back" size={15} />
	{t.back}
</a>
<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{privateData ? t.privateDescription : t.description}</p>
	</div>
</div>

<div class="panel-stack">
	<section class="panel" aria-labelledby="comparison-settings">
		<div class="panel-head">
			<h2 id="comparison-settings" class="research-section-title">{t.settings}</h2>
		</div>
		<form method="post" action="?/run" class="panel-body filters">
			{#if compareForm?.code}
				<p class="negative form-error" role="alert">{t.errors[compareForm.code]}</p>
			{/if}
			<label>{t.from}<input type="date" name="from" value={values.from} required /></label>
			<label>{t.to}<input type="date" name="to" value={values.to} required /></label>
			<label
				>{t.asOf}<input
					type="datetime-local"
					name="asOf"
					value={values.asOf}
					step="1"
					required
				/></label
			>
			<label
				>{t.direction}
				<select name="direction" value={values.direction}>
					{#each Object.entries(t.directions) as [value, label] (value)}
						<option {value}>{label}</option>
					{/each}
				</select>
			</label>
			<label
				>{t.scoreThreshold}<input
					type="number"
					name="scoreThreshold"
					value={values.scoreThreshold}
					min="0"
					max="100"
					step="any"
					required
				/></label
			>
			<label
				>{t.cost}<input
					type="number"
					name="costBps"
					value={values.costBps}
					min="0"
					max="1000"
					step="any"
					required
				/></label
			>
			<label
				>{t.slippage}<input
					type="number"
					name="slippageBps"
					value={values.slippageBps}
					min="0"
					max="1000"
					step="any"
					required
				/></label
			>
			<div class="form-actions"><button class="button primary">{t.run}</button></div>
		</form>
	</section>

	<section class="panel" aria-labelledby="comparison-results">
		<div class="panel-head">
			<h2 id="comparison-results" class="research-section-title">{t.results}</h2>
		</div>
		{#if report}
			<p class="panel-body cutoff muted small">
				{t.asOfCaption}
				<time class="numeric" datetime={report.settings.asOf}>{stamp(report.settings.asOf)}</time>
			</p>
			{#if report.eventCount === 0}<p class="panel-body muted">{t.noEvents}</p>{/if}
			<!-- Give keyboard users a focus target for the horizontal scroll area. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="table-wrap" role="region" aria-labelledby="comparison-results" tabindex="0">
				<table
					class="table results"
					class:three-cohorts={hasAi}
					aria-labelledby="comparison-results"
				>
					<thead>
						<tr>
							<th scope="col">{t.horizon}</th>
							{#each cohorts as cohort (cohort.kind)}
								<th scope="col">
									{t.cohorts[cohort.kind]}
									<span class="event-count">
										{t.eventCount(cohort.eventCount, number(cohort.eventCount, locale))}
									</span>
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each horizons as horizon (horizon)}
							<tr>
								<th scope="row">{t.sessions(horizon)}</th>
								{#each cohorts as cohort (cohort.kind)}
									{@const summary = cohort.horizons.find((item) => item.sessions === horizon)}
									<td>
										{#if summary}
											{@render statistics(summary, cohort.eventCount)}
										{:else}—{/if}
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if !privateData && report.offlineMock}
				{@const review = report.offlineMock}
				<section class="panel-body offline-mock" aria-labelledby="offline-mock-coverage">
					<h3 id="offline-mock-coverage">{t.offlineMockCoverage}</h3>
					<p class="muted small review-basis">{t.offlineMockCoverageBasis}</p>
					<dl class="review-counts">
						{#each offlineMockReasons as reason (reason)}
							<div>
								<dt>{t.offlineMockCounts[reason]}</dt>
								<dd class="numeric">{number(review[reason], locale)}</dd>
							</div>
						{/each}
					</dl>
					<p class="muted small">{t.offlineMockScope}</p>
				</section>
			{:else if !privateData && !hasAi}
				<p class="panel-body muted small offline-mock">{t.offlineMockUnavailable}</p>
			{/if}
			<details class="panel-body methodology">
				<summary>{t.method}</summary>
				<div class="method-notes">
					<p>{t.firstPublication}</p>
					<p>{privateData ? t.privateSubset : t.subset}</p>
					{#if !privateData && report.offlineMock}
						<p>{t.offlineMockTiming}</p>
						<p>{t.offlineMockUnverified}</p>
					{/if}
					<p>{t.returns}</p>
					<p>{t.tradeability}</p>
					<p>{t.descriptive}</p>
				</div>
				<dl class="source">
					<div>
						<dt>{t.sourceHash}</dt>
						<dd><code>{report.sourceHash}</code></dd>
					</div>
				</dl>
				{#if report.versions.length}
					<h3 id="comparison-versions">{t.versions}</h3>
					<div class="table-wrap">
						<table class="table" aria-labelledby="comparison-versions">
							<thead
								><tr
									><th scope="col">{t.strategy}</th><th scope="col">{t.strategyVersion}</th><th
										scope="col">{t.engineVersion}</th
									><th scope="col">{t.events}</th></tr
								></thead
							>
							<tbody>
								{#each report.versions as version (JSON.stringify( [version.strategyId, version.strategyVersion, version.engineVersion] ))}
									<tr>
										<th scope="row">{version.strategyId}</th><td>{version.strategyVersion}</td><td
											>{version.engineVersion}</td
										>
										<td class="numeric">{number(version.count, locale)}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</details>
		{:else}
			<p class="panel-body muted">{t.emptyResults}</p>
		{/if}
	</section>

	{#if report}
		<PerformanceDashboard {data} />
	{/if}

	{#if report}
		<section class="panel" id="holdout" aria-labelledby="holdout-title">
			<div class="panel-head">
				<div>
					<h2 id="holdout-title" class="research-section-title">{h.title}</h2>
					<p class="muted small">{h.description}</p>
				</div>
			</div>
			<dl class="panel-body inherited-settings">
				<div>
					<dt>{t.from} – {t.to}</dt>
					<dd>
						<time datetime={report.settings.from}>{report.settings.from}</time> –
						<time datetime={report.settings.to}>{report.settings.to}</time>
					</dd>
				</div>
				<div>
					<dt>{t.asOfCaption}</dt>
					<dd><time datetime={report.settings.asOf}>{stamp(report.settings.asOf)}</time></dd>
				</div>
				<div>
					<dt>{t.direction}</dt>
					<dd>{t.directions[report.settings.direction]}</dd>
				</div>
				<div>
					<dt>{t.scoreThreshold}</dt>
					<dd>{number(report.settings.scoreThreshold, locale, 2)}</dd>
				</div>
				<div>
					<dt>{t.cost}</dt>
					<dd>{number(report.settings.costBps, locale, 2)}</dd>
				</div>
				<div>
					<dt>{t.slippage}</dt>
					<dd>{number(report.settings.slippageBps, locale, 2)}</dd>
				</div>
			</dl>
			{#if data.savedHoldouts}
				<form
					class="panel-body filters holdout-form"
					method="post"
					action={`?/holdout&${new URLSearchParams({ report: report.id })}#holdout`}
				>
					{#if holdoutForm?.holdoutCode}
						<p class="negative form-error" role="alert">
							{holdoutForm.holdoutCode === 'invalid_private_holdout'
								? h.invalidRange
								: h.unavailable}
						</p>
					{/if}
					<label
						>{h.validationFrom}<input
							type="date"
							name="validationFrom"
							bind:value={validationFrom}
							aria-describedby="holdout-dates"
						/></label
					>
					<label
						>{h.testFrom}<input
							type="date"
							name="testFrom"
							bind:value={testFrom}
							aria-describedby="holdout-dates"
						/></label
					>
					<label
						>{h.gap}<input
							type="number"
							name="embargoSessions"
							min="0"
							step="1"
							bind:value={gap}
						/></label
					>
					<p class="muted small holdout-hint" id="holdout-dates">{h.defaultDates}</p>
					<div class="form-actions">
						<button type="submit" class="button primary">{h.run}</button>
					</div>
				</form>
			{:else}
				<p class="panel-body muted" role="status">{h.unavailable}</p>
			{/if}
		</section>
		{#if holdout}
			<HoldoutResults report={holdout} {locale} {stamp} />
		{/if}
		{#if data.savedHoldouts?.items.length || data.holdoutBefore}
			<section class="panel" id="saved-holdouts" aria-labelledby="saved-holdout-title">
				<div class="panel-head">
					<h2 id="saved-holdout-title" class="research-section-title">{h.saved}</h2>
				</div>
				<!-- Give keyboard users a focus target for the horizontal scroll area. -->
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div class="table-wrap saved-holdout-table" role="region" aria-label={h.pages} tabindex="0">
					<table class="table" aria-labelledby="saved-holdout-title">
						<thead
							><tr>
								<th scope="col">{h.validationFrom}</th><th scope="col">{h.testFrom}</th>
								<th scope="col">{h.gap}</th><th scope="col">{t.created}</th><th scope="col"
									>{h.open}</th
								>
							</tr></thead
						>
						<tbody>
							{#each data.savedHoldouts?.items ?? [] as item (item.id)}
								<tr>
									<td
										><time datetime={item.settings.validationFrom}
											>{item.settings.validationFrom}</time
										></td
									>
									<td><time datetime={item.settings.testFrom}>{item.settings.testFrom}</time></td>
									<td class="numeric">{number(item.settings.embargoSessions, locale)}</td>
									<td><time datetime={item.createdAt}>{stamp(item.createdAt)}</time></td>
									<td
										><a
											class="text-link"
											aria-current={item.id === holdout?.id ? 'page' : undefined}
											href={resolve(holdoutLink(report.id, item.id, data.holdoutBefore))}
											>{h.open}</a
										></td
									>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if data.holdoutBefore || data.savedHoldouts?.older}
					<nav class="panel-body holdout-pages" aria-label={h.pages}>
						{#if data.holdoutBefore}
							<a
								class="text-link"
								href={resolve(holdoutLink(report.id, holdout?.id, undefined, 'saved-holdouts'))}
								>{h.latest}</a
							>
						{/if}
						{#if data.savedHoldouts?.older}
							<a
								class="text-link"
								href={resolve(
									holdoutLink(report.id, holdout?.id, data.savedHoldouts.older, 'saved-holdouts')
								)}>{h.older}</a
							>
						{/if}
					</nav>
				{/if}
			</section>
		{/if}
	{/if}

	{#if report}
		<section class="panel" id="walk-forward" aria-labelledby="walk-forward-title">
			<div class="panel-head">
				<h2 id="walk-forward-title" class="research-section-title">{wf.title}</h2>
			</div>
			<div class="panel-body walk-forward-controls">
				<p>{wf.description}</p>
				<p class="muted">{wf.cadence}</p>
				{#if walkForwardError}
					<p role="alert" class="negative">{walkForwardError}</p>
				{/if}
				{#if walkForward}
					<p role="status">{walkForward.report ? wf.evaluationSaved : wf.planSaved}</p>
					<div class="walk-forward-actions">
						{#if !walkForward.report}
							<form
								method="post"
								action={`?/evaluateWalkForward&${walkForwardContext(report.id, walkForward.id)}#walk-forward`}
							>
								<button class="button" type="submit">{wf.evaluate}</button>
							</form>
						{/if}
						{#if !data.walkForwardId}
							<a
								class="text-link"
								href={resolve(
									`${route}?${walkForwardContext(report.id, walkForward.id)}#walk-forward`
								)}>{wf.open}</a
							>
						{/if}
					</div>
				{:else if !data.walkForwardUnavailable}
					<form
						method="post"
						action={`?/createWalkForward&${walkForwardContext(report.id)}#walk-forward`}
					>
						<button class="button" type="submit">{wf.create}</button>
					</form>
				{/if}
			</div>
			{#if walkForward}
				<WalkForwardResults review={walkForward} {locale} {stamp} settings={report.settings} />
			{/if}
		</section>
	{/if}

	<section class="panel" aria-labelledby="comparison-saved">
		<div class="panel-head">
			<h2 id="comparison-saved" class="research-section-title">{t.saved}</h2>
		</div>
		{#if data.saved.length}
			<ul class="saved">
				{#each data.saved as item (item.id)}
					<li>
						<a
							class="text-link"
							aria-current={item.id === report?.id ? 'page' : undefined}
							href={resolve(`${route}?${new URLSearchParams({ report: item.id })}`)}
						>
							<time datetime={item.settings.from}>{item.settings.from}</time> –
							<time datetime={item.settings.to}>{item.settings.to}</time>
							<span>{t.directions[item.settings.direction]}</span>
						</a>
						<p class="muted small">
							{t.created}
							<time class="numeric" datetime={item.createdAt}>{stamp(item.createdAt)}</time>
							<span aria-hidden="true">·</span>
							{t.eventCount(item.eventCount, number(item.eventCount, locale))}
							<span aria-hidden="true">·</span>
							{t.scoreThreshold}
							{number(item.settings.scoreThreshold, locale, 2)}
						</p>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="panel-body muted">{t.noSaved}</p>
		{/if}
	</section>
</div>

{#snippet statistics(summary: Horizon, events: number)}
	<dl class="main-stats">
		<div>
			<dt>{t.coverage}</dt>
			<dd class="numeric">
				{number(summary.completed, locale)}/{number(events, locale)} · {percent(
					summary.coverage,
					locale
				)}
			</dd>
		</div>
		<div>
			<dt>{t.netMean}</dt>
			<dd class="numeric">{points(summary.meanNetPct)}</dd>
		</div>
		<div>
			<dt>{t.pending}</dt>
			<dd class="numeric">{number(summary.pending, locale)}</dd>
		</div>
	</dl>
	<details class="statistics">
		<summary>{t.detailed}</summary>
		<dl>
			<div>
				<dt>{t.netMedian}</dt>
				<dd class="numeric">{points(summary.medianNetPct)}</dd>
			</div>
			<div>
				<dt>{t.netQuartiles}</dt>
				<dd class="numeric">{points(summary.p25NetPct)} / {points(summary.p75NetPct)}</dd>
			</div>
			<div>
				<dt>{t.benchmark}</dt>
				<dd class="numeric">{points(summary.meanNetBenchmarkExcessPct)}</dd>
			</div>
			<div>
				<dt>{t.benchmarkSamples}</dt>
				<dd class="numeric">{number(summary.benchmarkCount, locale)}</dd>
			</div>
			<div>
				<dt>{t.positive}</dt>
				<dd class="numeric">{percent(summary.positiveRate, locale)}</dd>
			</div>
			<div>
				<dt>{t.grossMfe}</dt>
				<dd class="numeric">{points(summary.meanMfePct)}</dd>
			</div>
			<div>
				<dt>{t.grossMae}</dt>
				<dd class="numeric">{points(summary.meanMaePct)}</dd>
			</div>
			<div>
				<dt>{t.closeToClose}</dt>
				<dd class="numeric">{points(summary.meanCloseToClosePct)}</dd>
			</div>
			<div>
				<dt>{t.closeToCloseSamples}</dt>
				<dd class="numeric">{number(summary.closeToCloseCount, locale)}</dd>
			</div>
			<div>
				<dt>{t.unfilled}</dt>
				<dd class="numeric">{number(summary.unfilled, locale)}</dd>
			</div>
			<div>
				<dt>{t.missing}</dt>
				<dd class="numeric">{number(summary.missing, locale)}</dd>
			</div>
			<div>
				<dt>{t.censored}</dt>
				<dd class="numeric">{number(summary.censored, locale)}</dd>
			</div>
		</dl>
	</details>
{/snippet}

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.filters {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px;
	}
	.filters label {
		display: grid;
		gap: 5px;
		min-width: 0;
		font-size: 13px;
		color: var(--muted);
	}
	.filters input,
	.filters select {
		min-width: 0;
		width: 100%;
		min-height: 44px;
		padding-inline: 10px;
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 7px;
		color: var(--text);
		font: inherit;
	}
	.form-error,
	.form-actions {
		grid-column: 1 / -1;
	}
	.holdout-form {
		border-top: 1px solid var(--border);
	}
	.holdout-hint {
		grid-column: 1 / -1;
		margin: 0;
	}
	.inherited-settings {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 24px;
		margin: 0;
	}
	.inherited-settings dt {
		color: var(--muted);
		font-size: 12px;
	}
	.inherited-settings dd {
		margin: 3px 0 0;
		font-weight: 650;
	}
	.saved-holdout-table table {
		min-width: 39rem;
	}
	.holdout-pages {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 20px;
	}
	.cutoff {
		padding-block: 10px;
	}
	.cutoff time {
		margin-inline-start: 6px;
		color: var(--text);
	}
	.results {
		min-width: 510px;
		table-layout: fixed;
	}
	.three-cohorts {
		min-width: 690px;
	}
	.results th:first-child {
		width: 108px;
	}
	.results td,
	.results th {
		vertical-align: top;
	}
	.results tbody th {
		text-align: left;
	}
	.event-count {
		display: block;
		margin-top: 4px;
		font-size: 12px;
		font-weight: 400;
	}
	dl {
		margin: 0;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 2px 0 0;
		font-size: 13px;
	}
	.main-stats,
	.statistics dl,
	.method-notes {
		display: grid;
		gap: 8px;
	}
	.statistics summary,
	.methodology summary {
		min-height: 44px;
		cursor: pointer;
		align-content: center;
		font-size: 13px;
		font-weight: 650;
	}
	.statistics dl {
		padding-bottom: 5px;
	}
	.methodology {
		border-top: 1px solid var(--border);
		padding-block-start: 0;
	}
	.method-notes {
		color: var(--muted);
		font-size: 13px;
		max-width: 85ch;
	}
	.offline-mock {
		border-top: 1px solid var(--border);
	}
	.review-basis {
		margin-top: 4px;
	}
	.review-counts {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 24px;
		margin-block: 10px;
	}
	.review-counts dd {
		font-weight: 650;
	}
	.source {
		margin-block: 12px;
	}
	.source dd {
		overflow-wrap: anywhere;
	}
	.saved {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	.saved li {
		padding: 4px 18px 12px;
		border-bottom: 1px solid var(--border);
	}
	.saved li:last-child {
		border-bottom: 0;
	}
	.saved a {
		justify-content: flex-start;
		flex-wrap: wrap;
		gap: 0 6px;
	}
	.saved a span {
		color: var(--muted);
		font-weight: 500;
	}
	@media (max-width: 860px) {
		.filters {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 450px) {
		.filters label:has(input[type='datetime-local']) {
			grid-column: 1 / -1;
		}
	}
	.walk-forward-controls {
		display: grid;
		justify-items: start;
		gap: 10px;
	}
	.walk-forward-controls p {
		margin: 0;
	}
	.walk-forward-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
	}
</style>
