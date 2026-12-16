<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import { analysisMessages, runStatusKey, strategyLabels } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import { localDateTime, messages, number, pricePercent } from '$lib/ui';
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
	let outcomes = $derived(data.outcomes);
	let research = $derived(data.research);
	let researchAvailable = $derived(data.researchAvailable);
	let report = $derived(research?.report);
	let pendingAvailability = $derived(new Set(research?.pendingAvailabilityInstrumentIds));
	let researchColumn = $derived(
		researchAvailable &&
			publication?.rankings.some(({ researchEligible, reviewed }) => researchEligible || reviewed)
	);
	let command = $derived(run ? 'pnpm analysis:private --run ' + run.runKey : '');
	let copyFeedback: 'copied' | 'copyManually' | null = $state(null);
	const timeZone = 'Asia/Tokyo';
	const reportSections = [
		'bullish_factors',
		'bearish_factors',
		'risk_factors',
		'catalysts',
		'invalidation_conditions'
	] as const;

	function params() {
		const query = new URLSearchParams();
		const {
			preparationId,
			runKey,
			direction,
			date,
			research,
			researchRun,
			exclusionsAfter,
			rankingRun,
			rankingAfter,
			rankingBefore,
			publicationExclusionsAfter,
			outcomesAfter,
			outcomesBefore
		} = data.selected;
		if (preparationId) query.set('preparation', preparationId);
		if (runKey) query.set('run', runKey);
		if (direction !== 'all') query.set('direction', direction);
		if (date) query.set('date', date);
		if (research) query.set('research', research);
		if (researchRun) query.set('researchRun', researchRun);
		if (exclusionsAfter !== null) query.set('exclusionsAfter', String(exclusionsAfter));
		if (rankingRun) query.set('rankingRun', rankingRun);
		if (rankingAfter !== null) query.set('rankingAfter', String(rankingAfter));
		if (rankingBefore !== null) query.set('rankingBefore', String(rankingBefore));
		if (publicationExclusionsAfter !== null)
			query.set('publicationExclusionsAfter', String(publicationExclusionsAfter));
		if (outcomesAfter !== null) query.set('outcomesAfter', outcomesAfter);
		if (outcomesBefore !== null) query.set('outcomesBefore', outcomesBefore);
		return query;
	}

	function action(
		name:
			| 'prepare'
			| 'advance'
			| 'queue'
			| 'retry'
			| 'researchSettings'
			| 'researchReview'
			| 'advanceOutcomes'
	) {
		const query = params();
		return query.size ? `?/${name}&${query}` : `?/${name}`;
	}

	function researchParams(runKey?: string, instrumentId?: string) {
		const query = params();
		query.delete('research');
		query.delete('researchRun');
		if (runKey && instrumentId) {
			query.set('researchRun', runKey);
			query.set('research', instrumentId);
		}
		return query;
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

	function outcomeReasonLabel(reason: string) {
		return Object.hasOwn(t.outcomes.reasons, reason)
			? t.outcomes.reasons[reason as keyof typeof t.outcomes.reasons]
			: t.outcomes.reasonFallback;
	}

	function outcomeStrategyLabel(strategy: string) {
		const labels = strategyLabels[locale];
		return Object.hasOwn(labels, strategy) ? labels[strategy as keyof typeof labels] : strategy;
	}

	function scheduledPreparationParams(preparationId: string) {
		const query = params();
		query.set('preparation', preparationId);
		query.delete('run');
		query.delete('exclusionsAfter');
		return query;
	}

	function preparationExclusionsParams(after: number | null) {
		const query = params();
		if (after === null) query.delete('exclusionsAfter');
		else query.set('exclusionsAfter', String(after));
		return query;
	}

	function rankingPageParams(
		runKey: string,
		bound: 'rankingBefore' | 'rankingAfter',
		rank: number
	) {
		const query = params();
		query.set('rankingRun', runKey);
		query.delete('rankingAfter');
		query.delete('rankingBefore');
		query.set(bound, String(rank));
		return query;
	}

	function publicationExclusionsParams(runKey: string, after: number | null) {
		const query = params();
		query.set('rankingRun', runKey);
		if (after === null) query.delete('publicationExclusionsAfter');
		else query.set('publicationExclusionsAfter', String(after));
		return query;
	}

	function outcomesPageParams(
		runKey: string,
		bound: 'outcomesBefore' | 'outcomesAfter',
		cursor: { instrumentId: string; eventId: string }
	) {
		const query = params();
		query.set('rankingRun', runKey);
		query.delete('outcomesBefore');
		query.delete('outcomesAfter');
		query.set(bound, `${cursor.instrumentId}/${cursor.eventId}`);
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

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
	<div class="actions">
		<a class="button" href={resolve('/market-data/watchlist/analysis/runs')}>{t.runs}</a>
		<a class="button" href={resolve('/market-data/watchlist/analysis/alerts')}>{t.alerts}</a>
		<a class="button" href={resolve('/market-data/watchlist/analysis/cohorts')}>{t.cohorts}</a>
		<a class="button" href={resolve('/market-data/watchlist/analysis/universe')}>{t.universe}</a>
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
				<h2 id="watchlist-schedule" class="research-section-title">{t.schedule}</h2>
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
			<h2 id="watchlist-preparation" class="research-section-title">{t.preparation}</h2>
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
					{#if preparation.excluded > 0}
						<div>
							<dt>{t.excluded}</dt>
							<dd>{number(preparation.excluded, locale)}</dd>
						</div>
					{/if}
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
		{#if preparation}
			{@const { items, nextAfter } = data.preparationExclusions}
			{@const after = data.selected.exclusionsAfter}
			{@render exclusions(items)}
			{#if after !== null && items.length === 0}
				<p class="panel-body muted">{t.noExclusionsOnPage}</p>
			{/if}
			{#if after !== null || nextAfter !== null}
				<nav class="panel-body actions" aria-label={t.exclusionsPages}>
					{#if after !== null}
						<a
							class="button"
							href={resolve(
								`/market-data/watchlist/analysis?${preparationExclusionsParams(null)}#watchlist-preparation`
							)}>{t.firstExclusionsPage}</a
						>
					{/if}
					{#if nextAfter !== null}
						<a
							class="button"
							rel="next"
							href={resolve(
								`/market-data/watchlist/analysis?${preparationExclusionsParams(nextAfter)}#watchlist-preparation`
							)}>{t.nextExclusionsPage}</a
						>
					{/if}
				</nav>
			{/if}
		{/if}
	</section>

	{#if run}
		<section class="panel" aria-labelledby="watchlist-analysis-run">
			<div class="panel-head">
				<h2 id="watchlist-analysis-run" class="research-section-title">{t.run}</h2>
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
			<h2 id="watchlist-ranking" class="research-section-title">{t.publication}</h2>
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
					{#if publication.excludedCount}
						<div>
							<dt>{t.excluded}</dt>
							<dd>{number(publication.excludedCount, locale)}</dd>
						</div>
					{/if}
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
			{#if researchAvailable && data.selected.research}
				<input type="hidden" name="research" value={data.selected.research} />
			{/if}
			{#if researchAvailable && data.selected.researchRun}
				<input type="hidden" name="researchRun" value={data.selected.researchRun} />
			{/if}
			{#if data.selected.exclusionsAfter !== null}
				<input type="hidden" name="exclusionsAfter" value={data.selected.exclusionsAfter} />
			{/if}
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
								{#if researchColumn}<th scope="col">{t.researchAction}</th>{/if}
							</tr>
						</thead>
						<tbody>
							{#each publication.rankings as row (row.instrumentId)}
								{@const retryAvailability =
									row.reviewed && research?.enabled && pendingAvailability.has(row.instrumentId)}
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
									{#if researchColumn}
										<td>
											{#if row.reviewed}
												<a
													class="text-link"
													href={resolve(
														`/market-data/watchlist/analysis?${researchParams(publication.runKey, row.instrumentId)}#watchlist-research`
													)}
													aria-label={t.viewResearchFor(symbolOf(row.instrumentId))}
													>{t.viewResearch}</a
												>
											{/if}
											{#if retryAvailability || (!row.reviewed && row.researchEligible)}
												<form
													method="post"
													action={action('researchReview') + '#watchlist-research'}
												>
													<input type="hidden" name="runKey" value={publication.runKey} />
													<input type="hidden" name="instrumentId" value={row.instrumentId} />
													<button
														class="button"
														type="submit"
														aria-label={retryAvailability
															? t.retryAvailabilityFor(symbolOf(row.instrumentId))
															: t.generateResearchFor(symbolOf(row.instrumentId))}
													>
														{retryAvailability ? t.retryAvailability : t.generateResearch}
													</button>
												</form>
											{/if}
										</td>
									{/if}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty">{t.noRanking}</p>
			{/if}
			{#if publication.previousBefore !== null || publication.nextAfter !== null}
				<nav class="panel-body actions" aria-label={t.rankingPagination}>
					{#if publication.previousBefore !== null}
						<a
							class="button"
							rel="prev"
							href={resolve(
								`/market-data/watchlist/analysis?${rankingPageParams(publication.runKey, 'rankingBefore', publication.previousBefore)}#watchlist-ranking`
							)}>{t.previousRankingPage}</a
						>
					{/if}
					{#if publication.nextAfter !== null}
						<a
							class="button"
							rel="next"
							href={resolve(
								`/market-data/watchlist/analysis?${rankingPageParams(publication.runKey, 'rankingAfter', publication.nextAfter)}#watchlist-ranking`
							)}>{ui.next}</a
						>
					{/if}
				</nav>
			{/if}
			{@const { items, nextAfter } = publication.exclusions}
			{@const after = data.selected.publicationExclusionsAfter}
			<div id="watchlist-publication-exclusions">
				{@render exclusions(items)}
				{#if after !== null && items.length === 0}
					<p class="panel-body muted">{t.noExclusionsOnPage}</p>
				{/if}
				{#if after !== null || nextAfter !== null}
					<nav class="panel-body actions" aria-label={t.publicationExclusionsPages}>
						{#if after !== null}
							<a
								class="button"
								href={resolve(
									`/market-data/watchlist/analysis?${publicationExclusionsParams(publication.runKey, null)}#watchlist-publication-exclusions`
								)}>{t.firstExclusionsPage}</a
							>
						{/if}
						{#if nextAfter !== null}
							<a
								class="button"
								rel="next"
								href={resolve(
									`/market-data/watchlist/analysis?${publicationExclusionsParams(publication.runKey, nextAfter)}#watchlist-publication-exclusions`
								)}>{t.nextExclusionsPage}</a
							>
						{/if}
					</nav>
				{/if}
			</div>
		{:else}
			<p class="empty">
				{data.selected.date ? t.noPublicationForDate(data.selected.date) : t.noPublication}
			</p>
		{/if}
	</section>

	<section class="panel" aria-labelledby="watchlist-outcomes">
		<div class="panel-head">
			<h2 id="watchlist-outcomes" class="research-section-title">{t.outcomes.title}</h2>
		</div>
		<div class="panel-body controls">
			{#if form?.outcomesError}
				<p class="negative" role="alert">{t.outcomes.errors[form.outcomesError]}</p>
			{/if}
			{#if !publication}
				<p class="small muted">{t.outcomes.noPublication}</p>
			{:else if !outcomes}
				{#if !form?.outcomesError}
					<p class="small muted">{t.outcomes.errors.unavailable}</p>
				{/if}
			{:else}
				{#if outcomes.items.length}
					<p>{t.outcomes.description}</p>
					<p class="small muted">
						{t.outcomes.interpretation}
						{t.outcomes.verification}
						{t.outcomes.limitations}
					</p>
				{:else}
					<p class="small muted">{t.outcomes.empty}</p>
				{/if}
				{#if outcomes.canAdvance}
					<form method="post" action={action('advanceOutcomes') + '#watchlist-outcomes'}>
						<input type="hidden" name="runKey" value={publication.runKey} />
						<button class="button" type="submit">{t.outcomes.advance}</button>
					</form>
				{/if}
				{#each outcomes.items as event (event.eventId)}
					<details class="outcome-event">
						<summary id={'outcome-' + event.eventId}>
							<strong>{symbolOf(event.instrumentId)}</strong>
							<span> · {outcomeStrategyLabel(event.strategyId)}</span>
							<span> · {directionLabel(event.direction)}</span>
							<span> · <time datetime={event.signalDate}>{event.signalDate}</time></span>
						</summary>
						<div class="controls outcome-content">
							<dl class="metrics">
								<div>
									<dt>{t.outcomes.signal}</dt>
									<dd><time datetime={event.signalDate}>{event.signalDate}</time></dd>
								</div>
								<div>
									<dt>{t.outcomes.observed}</dt>
									<dd><time datetime={event.observedDate}>{event.observedDate}</time></dd>
								</div>
								<div>
									<dt>{t.outcomes.published}</dt>
									<dd>
										<time datetime={event.firstPublishedAt}>
											{localDateTime(event.firstPublishedAt, timeZone, locale)}
										</time>
									</dd>
								</div>
								<div>
									<dt>{t.outcomes.firstRunKey}</dt>
									<dd><code class="run-key">{event.firstRunKey}</code></dd>
								</div>
							</dl>
							<div class="table-wrap">
								<table class="table" aria-labelledby={'outcome-' + event.eventId}>
									<thead>
										<tr>
											<th scope="col">{t.outcomes.horizon}</th>
											<th scope="col">{t.outcomes.state}</th>
											<th scope="col">{t.outcomes.entry}</th>
											<th scope="col">{t.outcomes.exit}</th>
											<th scope="col">{t.outcomes.return}</th>
											<th scope="col">{t.outcomes.benchmark}</th>
										</tr>
									</thead>
									<tbody>
										{#each event.horizons as horizon (horizon.sessions)}
											<tr>
												<th scope="row">{t.outcomes.sessions(horizon.sessions)}</th>
												<td>
													{t.outcomes.status[horizon.status]}
													{#if horizon.reason}
														<div class="muted small">{outcomeReasonLabel(horizon.reason)}</div>
													{/if}
												</td>
												<td>
													{#if horizon.entryDate}
														<time datetime={horizon.entryDate}>{horizon.entryDate}</time>
													{:else}—{/if}
												</td>
												<td>
													{#if horizon.exitDate}
														<time datetime={horizon.exitDate}>{horizon.exitDate}</time>
													{:else}—{/if}
												</td>
												<td>
													{pricePercent(horizon.directionalReturnPct, locale, true)}
													{#if horizon.closeToClosePct !== null || horizon.mfePct !== null || horizon.maePct !== null}
														<details class="small outcome-metrics">
															<summary>{t.outcomes.metrics}</summary>
															<dl>
																<dt>{t.outcomes.closeToClose}</dt>
																<dd>{pricePercent(horizon.closeToClosePct, locale, true)}</dd>
																<dt>{t.outcomes.mfe}</dt>
																<dd>{pricePercent(horizon.mfePct, locale, true)}</dd>
																<dt>{t.outcomes.mae}</dt>
																<dd>{pricePercent(horizon.maePct, locale, true)}</dd>
															</dl>
														</details>
													{/if}
												</td>
												<td class="numeric">{number(horizon.benchmarkExcessPct, locale, 1)}</td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						</div>
					</details>
				{/each}
				{#if outcomes.prevCursor || outcomes.nextCursor}
					<nav class="actions" aria-label={t.outcomes.pagination}>
						{#if outcomes.prevCursor}
							<a
								class="button"
								rel="prev"
								href={resolve(
									`/market-data/watchlist/analysis?${outcomesPageParams(publication.runKey, 'outcomesBefore', outcomes.prevCursor)}#watchlist-outcomes`
								)}>{t.outcomes.previousPage}</a
							>
						{/if}
						{#if outcomes.nextCursor}
							<a
								class="button"
								rel="next"
								href={resolve(
									`/market-data/watchlist/analysis?${outcomesPageParams(publication.runKey, 'outcomesAfter', outcomes.nextCursor)}#watchlist-outcomes`
								)}>{ui.next}</a
							>
						{/if}
					</nav>
				{/if}
			{/if}
		</div>
	</section>

	{#if researchAvailable}<section class="panel" aria-labelledby="watchlist-research">
			<div class="panel-head">
				<h2 id="watchlist-research" class="research-section-title">{t.researchTitle}</h2>
				{#if research}<span class="small">{research.enabled ? t.researchOn : t.researchOff}</span
					>{/if}
			</div>
			<div class="panel-body controls">
				{#if form?.researchError}<p class="negative" role="alert">
						{t.researchErrors[form.researchError]}
					</p>{/if}
				{#if research}
					<p>{t.researchDescription}</p>
					<form
						class="actions"
						method="post"
						action={action('researchSettings') + '#watchlist-research'}
					>
						<label class="research-checkbox">
							<input name="enabled" type="checkbox" value="true" checked={research.enabled} />
							{t.researchEnable}
						</label>
						<label>
							{t.researchMonthlyLimit}
							<input
								name="monthlyLimit"
								type="number"
								min="1"
								max={data.researchMonthlyMax}
								step="1"
								value={research.monthlyUsage.limit}
							/>
						</label>
						<button class="button" type="submit">{t.saveResearch}</button>
					</form>
					<dl class="metrics">
						<div>
							<dt>{t.researchDailyUsage}</dt>
							<dd>
								{number(research.usage.used, locale)} / {number(research.usage.limit, locale)}
							</dd>
						</div>
						<div>
							<dt>{t.researchMonthlyUsage}</dt>
							<dd>
								{number(research.monthlyUsage.used, locale)} / {number(
									research.monthlyUsage.limit,
									locale
								)}
							</dd>
						</div>
					</dl>
					{#if report}
						<article class="research-report" aria-labelledby="watchlist-research-report">
							<div class="actions research-report-heading">
								<h3 id="watchlist-research-report">
									{t.researchReport} · {symbolOf(report.instrumentId)}
								</h3>
								{#if data.selected.research}
									<a
										class="text-link"
										href={resolve(
											`/market-data/watchlist/analysis?${researchParams()}#watchlist-research`
										)}
									>
										{t.showLatestResearch}
									</a>
								{/if}
							</div>
							{#if publication?.runKey !== report.runKey}
								<p class="small muted">{t.researchOtherRanking}</p>
							{/if}
							<dl class="metrics">
								<div>
									<dt>{t.session}</dt>
									<dd><time datetime={report.session}>{report.session}</time></dd>
								</div>
								<div>
									<dt>{t.researchAssessmentLabel}</dt>
									<dd>{t.researchAssessment[report.output.assessment]}</dd>
								</div>
							</dl>
							<p>{report.output.summary}</p>
							{#each reportSections as section (section)}
								{#if report.output[section].length}
									<div>
										<h4>{t.researchSections[section]}</h4>
										<ul class="report-factors">
											{#each report.output[section] as factor, index (`${factor}:${index}`)}
												<li>{factor}</li>
											{/each}
										</ul>
									</div>
								{/if}
							{/each}
							{#if report.output.evidence_ids.length}
								<details>
									<summary>{t.researchEvidence}</summary>
									<dl class="research-evidence">
										{#each report.evidence.filter( ({ id }) => report.output.evidence_ids.includes(id) ) as evidence (evidence.id)}
											<div>
												<dt><code>{evidence.id}</code></dt>
												{#if evidence.kind === 'feature'}
													<dd>
														{evidence.feature} · {number(evidence.value, locale, 3)}
														{t.researchUnit[evidence.unit]}
													</dd>
												{:else if evidence.kind === 'signal'}
													<dd>
														{strategyLabels[locale][evidence.strategyId]} · {directionLabel(
															evidence.direction
														)}
													</dd>
												{:else}
													<dd>
														{t.researchScoreGroups[evidence.group]} · {number(
															evidence.value,
															locale,
															2
														)}
													</dd>
												{/if}
											</div>
										{/each}
									</dl>
								</details>
							{/if}
							<details>
								<summary>{t.researchAudit}</summary>
								<dl class="research-evidence">
									<div>
										<dt>{t.researchRunId}</dt>
										<dd class="run-key"><code>{report.runKey}</code></dd>
									</div>
									<div>
										<dt>{t.researchSource}</dt>
										<dd>{report.source}</dd>
									</div>
									<div>
										<dt>{report.availableAt ? a.availableAt : t.researchCreatedAt}</dt>
										<dd>
											<time datetime={report.availableAt ?? report.createdAt}>
												{localDateTime(report.availableAt ?? report.createdAt, timeZone, locale)}
											</time>
										</dd>
									</div>
									<div>
										<dt>{a.model}</dt>
										<dd><code>{report.modelId}</code></dd>
									</div>
									<div>
										<dt>{a.prompt}</dt>
										<dd><code>{report.promptVersion}</code></dd>
									</div>
									<div>
										<dt>{t.researchInput}</dt>
										<dd class="run-key"><code>{report.inputHash}</code></dd>
									</div>
								</dl>
							</details>
						</article>
					{:else}
						<p class="small muted">{t.noResearchReport}</p>
					{/if}
				{:else if !form?.researchError}
					<p class="small muted">{t.researchErrors.research_unavailable}</p>
				{/if}
			</div>
		</section>{/if}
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
	.research-checkbox {
		display: flex;
		align-items: center;
		min-height: 44px;
		gap: 8px;
	}
	.research-checkbox input {
		min-height: auto;
		width: 1rem;
		height: 1rem;
	}
	.research-report,
	.research-evidence {
		display: grid;
		gap: 10px;
	}
	.research-report {
		padding-block-start: 12px;
		border-block-start: 1px solid var(--border);
	}
	.research-report-heading {
		align-items: baseline;
		justify-content: space-between;
	}
	.report-factors {
		margin: 4px 0 0;
		padding-inline-start: 20px;
	}
	.research-evidence {
		margin: 8px 0 0;
	}
	.outcome-event {
		border-block-start: 1px solid var(--border);
	}
	.outcome-event > summary {
		padding-block: 10px;
	}
	.outcome-event summary {
		cursor: pointer;
	}
	.outcome-content {
		padding-block: 4px 10px;
	}
	.outcome-metrics dl {
		margin: 4px 0 0;
	}
</style>
