<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { instrumentName } from '@trendivis/providers/names';
	import { onMount } from 'svelte';
	import {
		analysisMessages,
		cohortKey,
		feedbackKey,
		runStatusKey,
		strategyLabels
	} from '$lib/analysis-messages';
	import type { FixtureRetentionPreview } from '$lib/server/v03/retention';
	import { localDateTime, messages, number, percent, pricePercent } from '$lib/ui';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(page.data.locale);
	let t = $derived(messages[locale]);
	let a = $derived(analysisMessages[locale]);
	let market = $derived(data.market);
	let session = $derived(data.session);
	let timeZone = $derived(data.market === 'JP' ? 'Asia/Tokyo' : 'America/New_York');
	let interactive = $state(false);
	onMount(() => {
		interactive = true;
	});
	let publications = $derived(data.published?.result);
	let instruments = $derived(new Map(publications?.instruments.map((item) => [item.id, item])));
	const sampleQuery = '{"version":"v1","where":{"field":"score","op":"gte","value":80}}';

	let savedQuery = $state.raw<{ original: string; current: string }>();
	let query = $derived(
		savedQuery?.original === data.screenQuery ? savedQuery.current : data.screenQuery
	);

	let retentionRun = $state('');
	let retentionResult = $state.raw<FixtureRetentionPreview | null>(null);
	let retentionPreview = $derived(
		retentionResult?.runKey === retentionRun ? retentionResult : null
	);
	let confirmation = $state('');
	let retentionBusy = $state(false);
	let retentionError = $state(false);

	function retentionUrl(runKey: string) {
		return resolve(`/api/v1/analysis/retention/${encodeURIComponent(runKey)}`);
	}

	async function previewCleanup(event: SubmitEvent) {
		event.preventDefault();
		retentionResult = null;
		retentionBusy = true;
		retentionError = false;
		confirmation = '';
		try {
			const response = await fetch(retentionUrl(retentionRun));
			if (!response.ok) throw new Error('Retention preview unavailable');
			retentionResult = (await response.json()) as FixtureRetentionPreview;
		} catch {
			retentionError = true;
		} finally {
			retentionBusy = false;
		}
	}

	async function purgeRun(event: SubmitEvent) {
		event.preventDefault();
		const preview = retentionPreview;
		if (
			!preview?.canPurge ||
			preview.purgeState === 'complete' ||
			confirmation !== preview.confirmation ||
			retentionBusy
		)
			return;

		retentionBusy = true;
		retentionError = false;
		try {
			const response = await fetch(retentionUrl(preview.runKey), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ confirmation })
			});
			if (response.ok) {
				retentionResult = { ...preview, purgeState: 'complete' };
				await invalidateAll();
			} else {
				const payload = (await response.json()) as { error?: { code?: string } };
				if (payload.error?.code === 'cleanup_pending') {
					retentionResult = { ...preview, purgeState: 'pending' };
					await invalidateAll();
				} else {
					retentionError = true;
				}
			}
		} catch {
			retentionError = true;
		} finally {
			confirmation = '';
			retentionBusy = false;
		}
	}

	function actionFor(name: 'enqueue' | 'saveScreen' | 'backtest') {
		const query = new URLSearchParams(page.url.searchParams);
		for (const action of ['/enqueue', '/saveScreen', '/backtest']) query.delete(action);
		if (name === 'enqueue') {
			query.set('market', market);
			if (session) query.set('session', session);
			else query.delete('session');
		}
		return query.size ? `?/${name}&${query}` : `?/${name}`;
	}

	function pageLink(index: number) {
		const params = new URLSearchParams(page.url.searchParams);
		params.set('page', String(index));
		return `/analysis?${params}` as const;
	}

	function elapsed(startedAt: string | null, finishedAt: string | null) {
		if (startedAt === null || finishedAt === null) return null;
		const seconds = (Date.parse(finishedAt) - Date.parse(startedAt)) / 1000;
		if (!Number.isFinite(seconds) || seconds < 0) return null;
		return new Intl.NumberFormat(locale, {
			style: 'unit',
			unit: 'second',
			maximumFractionDigits: 1
		}).format(seconds);
	}
</script>

<svelte:head><title>{a.title} · Trendivis</title></svelte:head>

<div class="page-heading">
	<div>
		<h1>{a.title}</h1>
		<p>{a.description}</p>
	</div>
	<button
		class="button primary"
		form="analysis-filters"
		formmethod="POST"
		formaction={actionFor('enqueue')}
	>
		{a.queue}
	</button>
</div>

{#if form?.error}
	<p class="feedback negative" role="alert">{a[feedbackKey(form.error, 'runError')]}</p>
{:else if form?.notice}
	<p class="feedback" role="status">{a[feedbackKey(form.notice, 'actionDone')]}</p>
{/if}

<div class="panel-stack">
	<section class="panel">
		<div class="panel-head">
			<h2>{a.rankings}</h2>
			{#if data.published?.stale}<span class="warning small">{t.stale}</span>{/if}
		</div>

		<form
			method="GET"
			action={resolve('/analysis')}
			class="panel-body filters"
			id="analysis-filters"
		>
			<label
				>{t.market}
				<select name="market" bind:value={market}>
					<option value="JP">{t.JP}</option>
					<option value="US">{t.US}</option>
				</select>
			</label>
			<label
				>{t.session}
				<input
					type="date"
					name="session"
					aria-label={t.session + ' · ' + a.latestSession}
					bind:value={session}
				/>
			</label>
			<label
				>{t.direction}
				<select name="direction" value={data.direction || 'all'}>
					<option value="all">{t.allDirections}</option>
					<option value="bull">{t.bullish}</option>
					<option value="bear">{t.bearish}</option>
					<option value="conflict">{a.conflict}</option>
				</select>
			</label>
			<button class="button">{t.apply}</button>

			<details
				class="screening"
				{@attach (element) => {
					if (data.screenQuery || data.screenName || form?.notice === 'saved') {
						element.open = true;
					}
				}}
			>
				<summary>{a.screen}</summary>
				<div class="screen-fields">
					{#if data.savedScreens.length}
						<label
							>{a.useScreen}
							<select
								name="screenName"
								value={data.screenName}
								onchange={(event) => {
									savedQuery = {
										original: data.screenQuery,
										current:
											data.savedScreens.find(({ name }) => name === event.currentTarget.value)
												?.query ?? ''
									};
								}}
							>
								<option value="">{a.noSavedScreen}</option>
								{#each data.savedScreens as saved (saved.name)}
									<option value={saved.name}>{saved.name}</option>
								{/each}
							</select>
						</label>
					{/if}
					<label
						>{a.screen}
						<textarea
							name="screenQuery"
							rows="3"
							maxlength="4000"
							placeholder={sampleQuery}
							aria-describedby="screen-hint"
							value={query}
							oninput={(event) => {
								savedQuery = { original: data.screenQuery, current: event.currentTarget.value };
							}}
						></textarea>
					</label>
					<p class="small muted" id="screen-hint">{a.screenHint}</p>
					{#if data.screenError}<p class="negative small" role="alert">{a.invalidScreen}</p>{/if}
					<div class="screen-actions">
						<button class="button">{t.apply}</button>
						<button
							class="button"
							type="button"
							disabled={!interactive}
							onclick={() => {
								savedQuery = { original: data.screenQuery, current: sampleQuery };
							}}>{a.screenExample}</button
						>
					</div>
				</div>
			</details>
		</form>
		{#if query.trim()}
			<form method="POST" action={actionFor('saveScreen')} class="panel-body save-screen">
				<input type="hidden" name="query" value={query} />
				<input type="hidden" name="market" value={data.market} />
				<input type="hidden" name="session" value={data.session} />
				<input type="hidden" name="direction" value={data.direction} />
				<label
					>{a.screenName}<input
						name="name"
						required
						maxlength="48"
						value={data.screenName}
					/></label
				>
				<button class="button">{a.saveScreen}</button>
			</form>
		{/if}

		{#if data.published && publications}
			<p class="small muted published">
				{t.session} <strong class="numeric">{data.published.run.sessionDate}</strong>
				<span aria-hidden="true">·</span>
				{a.publishedAt}
				<time datetime={data.published.publishedAt}>
					{localDateTime(data.published.publishedAt, timeZone, locale)}
				</time>
				{#if data.notifications}
					<span aria-hidden="true">·</span>
					<span>
						{t.notification}
						<strong class="numeric">{number(data.notifications.ready, locale)}</strong>
						{a.previewReady},
						<strong class="numeric">{number(data.notifications.suppressed, locale)}</strong>
						{a.previewSuppressed}
					</span>
				{/if}
			</p>
			{#if publications.analysis.rankings.length}
				<div class="table-wrap">
					<table class="table">
						<thead
							><tr>
								<th scope="col">{a.rank}</th><th scope="col">{t.instrument}</th><th scope="col"
									>{t.direction}</th
								>
								<th scope="col">{t.score}</th><th scope="col">{a.grade}</th><th
									class="wide"
									scope="col">{a.strategies}</th
								>
							</tr></thead
						>
						<tbody>
							{#each publications.analysis.rankings as candidate (candidate.instrument_id)}
								{@const instrument = instruments.get(candidate.instrument_id)}
								<tr>
									<td class="numeric">{candidate.rank}</td>
									<td>
										<a
											class="text-link"
											href={resolve(
												`/analysis/${data.market}/${encodeURIComponent(candidate.instrument_id)}?${new URLSearchParams({ run: data.published.run.runKey })}`
											)}
										>
											<strong class="numeric"
												>{instrument?.symbol ?? candidate.instrument_id}</strong
											>
										</a>
										{#if instrument}<span class="instrument-name muted small"
												>{instrumentName(instrument, locale)}</span
											>{/if}
									</td>
									<td
										class={candidate.direction === 'bull'
											? 'positive'
											: candidate.direction === 'bear'
												? 'negative'
												: 'muted'}
									>
										{candidate.direction === 'bull'
											? t.bullish
											: candidate.direction === 'bear'
												? t.bearish
												: a.conflict}
									</td>
									<td class="numeric">{number(candidate.score, locale, 1)}</td>
									<td class="numeric">{candidate.grade ?? '—'}</td>
									<td class="wide"
										>{candidate.strategy_ids
											.map((strategy) => strategyLabels[locale][strategy])
											.join(locale === 'ja' ? '、' : ', ')}</td
									>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if data.pages > 1}
					<nav class="panel-body pagination" aria-label={a.rankings}>
						{#if data.page > 1}<a class="text-link" href={resolve(pageLink(data.page - 1))}
								>{a.previous}</a
							>{/if}
						<span class="small muted numeric">{data.page} / {data.pages} · {data.total}</span>
						{#if data.page < data.pages}<a class="text-link" href={resolve(pageLink(data.page + 1))}
								>{t.next}</a
							>{/if}
					</nav>
				{/if}
			{:else}<p class="empty">{a.noCandidates}</p>{/if}
		{:else}<p class="empty">{a.noPublished}</p>{/if}
	</section>

	{#if data.screened?.length}
		<section class="panel">
			<div class="panel-head"><h2>{a.screenMatches}</h2></div>
			<div class="table-wrap">
				<table class="table">
					<thead
						><tr
							><th scope="col">{t.instrument}</th><th scope="col">{a.rank}</th><th scope="col"
								>{t.score}</th
							></tr
						></thead
					>
					<tbody>
						{#each data.screened as result (result.instrument.id)}
							<tr>
								<td
									><b class="numeric">{result.instrument.symbol}</b>
									<span class="muted">{instrumentName(result.instrument, locale)}</span></td
								>
								<td class="numeric">{number(result.rank, locale)}</td><td class="numeric"
									>{number(result.score, locale, 1)}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</section>
	{/if}

	<div class="data-layout">
		<section class="panel">
			<div class="panel-head"><h2>{a.runHistory}</h2></div>
			{#if data.published}
				{@const publication = data.published}
				<dl class="panel-body metrics ops-metrics">
					<div>
						<dt>{a.lastSuccess}</dt>
						<dd>
							<time datetime={publication.publishedAt}
								>{localDateTime(publication.publishedAt, timeZone, locale)}</time
							>
						</dd>
					</div>
					<div>
						<dt>{a.inputCutoff}</dt>
						<dd>
							<time datetime={publication.run.inputCutoffAt}
								>{localDateTime(publication.run.inputCutoffAt, timeZone, locale)}</time
							>
						</dd>
					</div>
					<div>
						<dt>{a.freshness}</dt>
						<dd class:warning={publication.stale}>{publication.stale ? t.stale : a.current}</dd>
					</div>
					<div>
						<dt>{a.featureVersion}</dt>
						<dd>{publication.run.featureVersion}</dd>
					</div>
					<div>
						<dt>{a.strategyVersion}</dt>
						<dd>{publication.run.strategyVersion}</dd>
					</div>
				</dl>
			{/if}
			{#if data.runs.length}
				<div class="table-wrap">
					<table class="table">
						<thead
							><tr
								><th scope="col">{t.session}</th><th scope="col">{t.result}</th><th scope="col"
									>{a.processed}</th
								><th scope="col">{a.failed}</th><th scope="col">{a.candidates}</th></tr
							></thead
						>
						<tbody>
							{#each data.runs as run (run.runKey)}
								{@const duration = elapsed(run.startedAt, run.finishedAt)}
								<tr>
									<td class="numeric">{run.sessionDate}</td>
									<td>
										{a[runStatusKey[run.status]]}
										<dl class="run-detail muted small">
											<div>
												<dt>{a.runAttempts}</dt>
												<dd class="numeric">{number(run.attempts, locale)}</dd>
											</div>
											{#if duration !== null}
												<div>
													<dt>{a.runElapsed}</dt>
													<dd class="numeric">{duration}</dd>
												</div>
											{/if}
											{#if run.retryAfterAt}
												<div>
													<dt>{a.runRetryAt}</dt>
													<dd>
														<time datetime={run.retryAfterAt}
															>{localDateTime(run.retryAfterAt, timeZone, locale)}</time
														>
													</dd>
												</div>
											{/if}
										</dl>
									</td>
									<td class="numeric">{run.completedCount}/{run.eligibleCount}</td>
									<td class="numeric">{run.failedCount}</td><td class="numeric"
										>{run.candidateCount}</td
									>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}<p class="empty">{a.noRuns}</p>{/if}
		</section>
		<section class="panel">
			<div class="panel-head"><h2>{a.budget}</h2></div>
			<div class="panel-body budget">
				<strong class="numeric">{data.usage.used} / {data.usage.limit}</strong>
				<time class="muted small numeric" datetime={data.usage.day}>{data.usage.day}</time>
				<p class="muted small">{a.fixtureReviewHint}</p>
			</div>
		</section>
	</div>

	<section class="panel">
		<div class="panel-head">
			<div>
				<h2>{t.backtest}</h2>
				<p class="small muted">{a.backtestDescription}</p>
			</div>
			<form method="POST" action={actionFor('backtest')}>
				<input type="hidden" name="market" value={data.market} />
				<input type="hidden" name="session" value={data.session} />
				<input type="hidden" name="runKey" value={data.published?.run.runKey ?? ''} />
				<button class="button" disabled={!data.published}>{a.evaluate}</button>
			</form>
		</div>
		{#if data.backtest}
			{@const backtest = data.backtest}
			<dl class="panel-body metrics">
				<div>
					<dt>{a.completedOutcomes}</dt>
					<dd>{number(backtest.rows.filter((row) => row.status === 'complete').length, locale)}</dd>
				</div>
				<div>
					<dt>{a.transactionCost}</dt>
					<dd>{number(backtest.costBps, locale, 2)}</dd>
				</div>
				<div>
					<dt>{a.slippage}</dt>
					<dd>{number(backtest.slippageBps, locale, 2)}</dd>
				</div>
				<div>
					<dt>{a.scoreThreshold}</dt>
					<dd>{number(backtest.scoreThreshold, locale, 1)}</dd>
				</div>
			</dl>
			<div class="table-wrap">
				<table class="table">
					<thead
						><tr>
							<th scope="col">{t.horizon}</th><th scope="col">{t.coverage}</th><th scope="col"
								>{t.outcomesPending}</th
							>
							<th scope="col">{a.meanNetReturn}</th><th scope="col">{t.benchmark}</th><th
								scope="col">{t.accuracy}</th
							>
						</tr></thead
					>
					<tbody>
						{#each backtest.horizons as horizon (horizon.horizon)}
							<tr>
								<td class="numeric">{horizon.horizon}</td>
								<td class="numeric"
									>{horizon.count}/{horizon.total} · {percent(horizon.coverage, locale)}</td
								>
								<td class="numeric">{number(horizon.pending, locale)}</td>
								<td class="numeric">{pricePercent(horizon.meanPct, locale, true)}</td>
								<td class="numeric">{pricePercent(horizon.meanBenchmarkExcessPct, locale, true)}</td
								>
								<td class="numeric">{percent(horizon.directionalAccuracy, locale)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<details class="panel-body limitations">
				<summary>{a.backtestCohorts}</summary>
				<div class="table-wrap">
					<table class="table">
						<thead
							><tr>
								<th scope="col">{a.backtestCohorts}</th><th scope="col">{a.candidates}</th>
								{#each backtest.horizons as horizon (horizon.horizon)}
									<th scope="col">{horizon.horizon} {t.sessions}</th>
								{/each}
							</tr></thead
						>
						<tbody>
							{#each backtest.cohorts as cohort (cohort.kind)}
								<tr>
									<td>{a[cohortKey[cohort.kind]]}</td>
									<td class="numeric"
										>{cohort.observationCount}/{cohort.baselineObservationCount}</td
									>
									{#each cohort.horizons as horizon (horizon.horizon)}
										<td class="numeric">{pricePercent(horizon.meanPct, locale, true)}</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			</details>
			{#if backtest.limitations.length}
				<details class="panel-body limitations">
					<summary>{a.limitations}</summary>
					<ul class="small muted">
						{#each backtest.limitations as limitation (limitation)}
							<li>{limitation}</li>
						{/each}
					</ul>
				</details>
			{/if}
		{/if}
	</section>
	<details class="panel retention">
		<summary class="panel-body">{a.retention}</summary>
		<div class="panel-body retention-body">
			<p class="small muted">{a.retentionImpact} {a.retentionRetained}</p>
			<form class="retention-form" onsubmit={previewCleanup}>
				<label
					>{a.retentionRun}
					<input
						bind:value={retentionRun}
						list="analysis-run-ids"
						required
						pattern={'[0-9a-f]{64}'}
						maxlength="64"
						spellcheck="false"
						autocomplete="off"
						disabled={!interactive || retentionBusy}
					/>
				</label>
				<datalist id="analysis-run-ids">
					{#each data.runs as run (run.runKey)}
						<option value={run.runKey} label={run.sessionDate + ' · ' + a[runStatusKey[run.status]]}
						></option>
					{/each}
				</datalist>
				<button class="button" disabled={!interactive || retentionBusy}>{a.retentionPreview}</button
				>
			</form>
			{#if retentionBusy && !retentionPreview}
				<p class="small muted" role="status">{a.retentionLoading}</p>
			{/if}
			{#if retentionError}
				<p class="small negative" role="alert">{a.retentionError}</p>
			{/if}
			{#if retentionPreview}
				<dl class="metrics">
					<div>
						<dt>{t.market}</dt>
						<dd>{t[retentionPreview.market]}</dd>
					</div>
					<div>
						<dt>{t.session}</dt>
						<dd>{retentionPreview.sessionDate}</dd>
					</div>
					<div>
						<dt>{a.retentionReviews}</dt>
						<dd>{number(retentionPreview.researchCount, locale)}</dd>
					</div>
					<div>
						<dt>{a.retentionBacktests}</dt>
						<dd>{number(retentionPreview.backtestCount, locale)}</dd>
					</div>
				</dl>
				{#if retentionPreview.purgeState === 'complete'}
					<p class="small" role="status">{a.retentionComplete}</p>
				{:else if retentionPreview.canPurge}
					{#if retentionPreview.purgeState === 'pending'}
						<p class="small warning" role="status">{a.retentionPending}</p>
					{/if}
					<form class="retention-form" onsubmit={purgeRun}>
						<label
							>{a.retentionConfirmation}
							<code class="confirmation">{retentionPreview.confirmation}</code>
							<input
								bind:value={confirmation}
								required
								spellcheck="false"
								autocomplete="off"
								disabled={retentionBusy}
							/>
						</label>
						<button
							class="button negative"
							disabled={retentionBusy || confirmation !== retentionPreview.confirmation}
						>
							{retentionPreview.purgeState === 'pending' ? a.retentionRetry : a.retentionDelete}
						</button>
					</form>
				{:else}
					<p class="small muted">
						{retentionPreview.reason === 'run_not_terminal'
							? a.retentionActive
							: a.retentionUnavailable}
					</p>
				{/if}
			{/if}
		</div>
	</details>
</div>

<style>
	.feedback {
		margin-block: 0 16px;
		font-size: 13px;
	}
	.filters {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr)) auto;
		align-items: end;
		gap: 12px;
	}
	label {
		display: grid;
		gap: 5px;
		min-width: 0;
		color: var(--muted);
		font-size: 12px;
		font-weight: 650;
	}
	input,
	select,
	textarea {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 8px 10px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: var(--bg);
		color: var(--text);
		font: inherit;
	}
	textarea {
		resize: vertical;
		font-family: var(--mono);
		font-weight: 400;
	}
	.screening {
		grid-column: 1 / -1;
	}
	summary {
		min-height: 44px;
		align-content: center;
		cursor: pointer;
		font-size: 13px;
		font-weight: 650;
	}
	.screen-fields {
		display: grid;
		gap: 8px;
		justify-items: start;
	}
	.screen-fields label {
		width: 100%;
	}
	.screen-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.save-screen {
		display: flex;
		gap: 12px;
		align-items: end;
		flex-wrap: wrap;
		border-top: 1px solid var(--border);
	}
	.published {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		padding: 10px 18px;
		border-top: 1px solid var(--border);
	}
	.instrument-name {
		display: block;
	}
	.pagination {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 16px;
	}
	.budget {
		display: grid;
		gap: 6px;
	}
	.budget strong {
		font-size: 23px;
	}
	.metrics {
		display: flex;
		flex-wrap: wrap;
		gap: 14px 28px;
		margin: 0;
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.metrics dd {
		margin: 4px 0 0;
		font-weight: 700;
		font-family: var(--mono);
	}
	.ops-metrics {
		gap: 10px 16px;
	}
	.ops-metrics dd {
		font-size: 12px;
		overflow-wrap: anywhere;
	}
	.run-detail {
		display: grid;
		gap: 2px;
		margin: 3px 0 0;
	}
	.run-detail div {
		display: flex;
		flex-wrap: wrap;
		gap: 0 6px;
	}
	.run-detail dd {
		margin: 0;
	}
	.limitations {
		padding-block: 0 12px;
	}
	.limitations ul {
		margin-top: 0;
		padding-inline-start: 18px;
	}
	.retention > summary {
		padding-block: 0;
	}
	.retention-body {
		display: grid;
		gap: 12px;
		border-top: 1px solid var(--border);
	}
	.retention-form {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px;
	}
	.retention-form label {
		flex: 1 0 min(100%, 360px);
	}
	.confirmation {
		font-weight: 400;
		overflow-wrap: anywhere;
	}
	@media (max-width: 767px) {
		.filters {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.wide {
			display: none;
		}
	}
	@media (max-width: 520px) {
		.page-heading,
		.panel-head:has(form) {
			flex-wrap: wrap;
		}
	}
</style>
