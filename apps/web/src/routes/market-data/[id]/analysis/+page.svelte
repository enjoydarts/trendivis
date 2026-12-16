<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import { analysisMessages } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import PrivateRetentionPanel from '$lib/components/PrivateRetentionPanel.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import { marketDataMessages } from '../../messages';
	import { privateAnalysisMessages, privateBenchmarkLabels } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(privateAnalysisMessages[locale]);
	let ui = $derived(messages[locale]);
	let instrument = $derived(data.instrument);
	let run = $derived(data.run);
	let selectedSession = $derived(form?.session ?? data.session);
	let selectedBenchmark = $derived(form?.benchmarkId ?? data.benchmarkId);
	let queueError = $derived.by(() => {
		if (!form?.queueError) return null;
		if (instrument.market === 'US') {
			if (form.queueError === 'invalidBenchmark') return t.usInvalidBenchmark;
			if (form.queueError === 'benchmarkNotReady') return t.usBenchmarkNotReady;
		}
		return t.queueError[form.queueError];
	});
	let command = $derived(run ? 'pnpm analysis:private --run ' + run.runKey : '');
	let copyFeedback: 'copied' | 'copyManually' | null = $state(null);
	let featureLabels = $derived({
		sma_20: 'SMA 20',
		rsi_14: ui.rsi,
		macd_line: ui.macd,
		relative_strength_20: t.relative20,
		relative_strength_60: t.relative60
	});

	function retentionAction(name: 'purge' | 'continueCleanup', key: string) {
		return `?/${name}&${new URLSearchParams({ session: data.session, run: key })}#run-retention`;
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

<svelte:head><title>{instrument.symbol} · {t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/[id]', { id: instrument.id })}>
	<Icon name="back" size={15} />
	{instrument.symbol}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{instrumentName(instrument, locale)} · {instrument.symbol}</p>
	</div>
</div>

<div class="panel-stack">
	<section class="panel" aria-labelledby="queue-analysis">
		<div class="panel-head">
			<h2 id="queue-analysis" class="research-section-title">{t.queue}</h2>
		</div>
		<div class="panel-body">
			<p>{t.description}</p>
			<form method="post" action="?/queue" class="analysis-form">
				<label>
					{t.session}
					<input name="session" type="date" bind:value={selectedSession} required />
				</label>
				{#if data.benchmarkOptions.length}
					<label>
						{t.benchmarkOption}
						<select name="benchmarkId" bind:value={selectedBenchmark}>
							<option value="">{t.noBenchmark}</option>
							{#each data.benchmarkOptions as id (id)}
								<option value={id}>{privateBenchmarkLabels[locale][id]}</option>
							{/each}
						</select>
					</label>
				{/if}
				<button class="button" type="submit">{t.queue}</button>
				{#if instrument.market === 'US'}
					<button
						class="button"
						type="submit"
						formmethod="get"
						formaction={resolve('/market-data/[id]/analysis', { id: instrument.id })}
						>{t.split.check}</button
					>
				{/if}
			</form>
			{#if queueError}
				<div class="negative" role="alert">
					<p>{queueError}</p>
					{#if form?.preparation}
						<p class="small">{marketDataMessages[locale].preparation[form.preparation.state]}</p>
					{/if}
				</div>
			{/if}
		</div>
	</section>

	{#if data.split && selectedSession === data.session}
		{@const { window, observation, preparation } = data.split}
		<section class="panel" id="split-coverage" aria-labelledby="selected-split-coverage">
			<div class="panel-head">
				<h2 id="selected-split-coverage" class="research-section-title">{t.split.title}</h2>
			</div>
			<div class="panel-body run-details">
				{#if form?.splitError}
					<p class="negative" role="alert">{t.split.error[form.splitError]}</p>
				{/if}
				{#if window}
					<dl class="analysis-metrics">
						<div>
							<dt>{t.split.requiredRange(number(preparation.requiredSessions, locale))}</dt>
							<dd>
								<time datetime={window.from}>{window.from}</time> –
								<time datetime={window.to}>{window.to}</time>
							</dd>
						</div>
						{#if observation}
							<div>
								<dt>{t.split.observationRange}</dt>
								<dd>
									<time datetime={observation.from}>{observation.from}</time> –
									<time datetime={observation.to}>{observation.to}</time>
								</dd>
							</div>
							<div>
								<dt>{t.split.observedAt}</dt>
								<dd>
									<time datetime={observation.observedAt}>
										{localDateTime(observation.observedAt, instrument.timezone, locale)}
									</time>
								</dd>
							</div>
							<div>
								<dt>{t.split.eventCount}</dt>
								<dd>{number(observation.eventCount, locale)}</dd>
							</div>
							{#if observation.confirmedAt}
								<div>
									<dt>{t.split.confirmedAt}</dt>
									<dd>
										<time datetime={observation.confirmedAt}>
											{localDateTime(observation.confirmedAt, instrument.timezone, locale)}
										</time>
									</dd>
								</div>
							{/if}
						{/if}
					</dl>
					{#if !observation}
						<p>{t.split.missing}</p>
					{:else if observation.confirmedAt}
						<p role="status">{t.split.confirmed}</p>
					{:else if preparation.state === 'adjustment_unverified'}
						{#if observation.eventCount === 0}<p>{t.split.empty}</p>{/if}
						<form
							class="split-attestation"
							method="post"
							action={`?/confirmSplitCoverage&${new URLSearchParams({
								session: data.session,
								...(selectedBenchmark ? { benchmarkId: selectedBenchmark } : {})
							})}#split-coverage`}
						>
							<input type="hidden" name="session" value={data.session} />
							<input type="hidden" name="observationOrder" value={observation.observationOrder} />
							<p>{t.split.instructions}</p>
							<label class="check">
								<input type="checkbox" name="confirmed" value="true" required />
								{t.split.attest}
							</label>
							<button class="button" type="submit">{t.split.confirm}</button>
						</form>
					{/if}
					{#if preparation.state !== 'bars_ready' && (observation?.confirmedAt || preparation.state !== 'adjustment_unverified')}
						<p>{marketDataMessages[locale].preparation[preparation.state]}</p>
					{/if}
					<div>
						<a
							class="text-link"
							href={resolve(
								`/market-data/[id]?${new URLSearchParams({ from: data.session, to: data.session, maintenance: '1' })}#split-history-label`,
								{ id: instrument.id }
							)}>{t.split.retrieve}</a
						>
					</div>
				{:else}
					<p>{marketDataMessages[locale].preparation[preparation.state]}</p>
				{/if}
			</div>
		</section>
	{/if}

	{#if run}
		<section class="panel" aria-labelledby="analysis-run">
			<div class="panel-head">
				<h2 id="analysis-run" class="research-section-title">{t.run}</h2>
				<a
					class="text-link"
					href={resolve(
						`/market-data/[id]/analysis?${new URLSearchParams({ session: data.session, run: run.runKey })}`,
						{ id: instrument.id }
					)}
					data-sveltekit-reload>{t.refresh}</a
				>
			</div>
			<div class="panel-body run-details">
				<p role="status">{t.runStatus[run.status]}</p>
				<dl class="analysis-metrics">
					<div>
						<dt>{t.runId}</dt>
						<dd class="run-id"><code>{run.runKey}</code></dd>
					</div>
					<div>
						<dt>{t.session}</dt>
						<dd><time datetime={data.session}>{data.session}</time></dd>
					</div>
					<div>
						<dt>{t.inputCutoff}</dt>
						<dd>
							<time datetime={run.inputCutoffAt}>
								{localDateTime(run.inputCutoffAt, instrument.timezone, locale)}
							</time>
						</dd>
					</div>
					{#if run.status === 'queued' && run.retryAfterAt}
						<div>
							<dt>{t.workerStart}</dt>
							<dd>
								<time datetime={run.retryAfterAt}>
									{localDateTime(run.retryAfterAt, instrument.timezone, locale)}
								</time>
							</dd>
						</div>
					{/if}
					{#if data.summary?.benchmark}
						<div>
							<dt>{t.benchmark}</dt>
							<dd>{instrumentName(data.summary.benchmark, locale)}</dd>
						</div>
					{/if}
				</dl>
				{#if run.status === 'queued' || run.status === 'active'}
					<div class="analysis-form">
						<label class="command">
							{t.command}
							<input value={command} readonly spellcheck="false" />
						</label>
						<button class="button" type="button" onclick={copyCommand}>{t.copy}</button>
					</div>
					{#if copyFeedback}<p class="small muted" role="status">{t[copyFeedback]}</p>{/if}
				{:else if (run.status === 'partial' || run.status === 'failed') && run.retryAfterAt}
					<form
						method="post"
						action={`?/retry&${new URLSearchParams({ session: data.session, run: run.runKey })}`}
					>
						<button class="button" type="submit">{t.retry}</button>
					</form>
				{/if}
			</div>
		</section>
	{/if}

	{#if data.retention}
		<PrivateRetentionPanel
			preview={data.retention}
			{locale}
			fresh={data.retentionFresh}
			error={form?.retentionError}
			purgeAction={retentionAction('purge', data.retention.runKey)}
			cleanupAction={retentionAction('continueCleanup', data.retention.runKey)}
			timezone={instrument.timezone}
		/>
	{/if}

	{#if data.summary}
		<div class="data-layout">
			<section class="panel" aria-labelledby="analysis-indicators">
				<div class="panel-head">
					<h2 id="analysis-indicators" class="research-section-title">{t.features}</h2>
				</div>
				<dl class="panel-body analysis-metrics">
					{#each data.summary.features as feature (feature.key)}
						<div>
							<dt>{featureLabels[feature.key]}</dt>
							<dd class="numeric">{number(feature.value, locale, 2)}</dd>
						</div>
					{/each}
				</dl>
			</section>
			<section class="panel" aria-labelledby="analysis-scoring">
				<div class="panel-head">
					<h2 id="analysis-scoring" class="research-section-title">{t.scoring}</h2>
					<span class="small muted">{run?.strategyVersion ?? ''}</span>
				</div>
				<div class="panel-body">
					<p>{t[data.summary.eligibility]}</p>
					{#if instrument.market === 'US' && (data.summary.exclusionReason === 'raw_turnover_unavailable' || data.summary.exclusionReason === 'volume_unavailable')}
						<p>{t.usRawTurnoverUnavailable}</p>
					{/if}
				</div>
				{#if data.summary.scoring}
					<div class="table-wrap">
						<table class="table">
							<thead>
								<tr>
									<th scope="col">{ui.direction}</th>
									<th scope="col">{ui.score}</th>
									<th scope="col">{analysisMessages[locale].grade}</th>
								</tr>
							</thead>
							<tbody>
								{#each data.summary.scoring as row (row.direction)}
									<tr>
										<th scope="row">{row.direction === 'bull' ? ui.bullish : ui.bearish}</th>
										<td class="numeric">{number(row.score, locale, 1)}</td>
										<td>{row.grade ?? '—'}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</section>
		</div>
	{/if}
</div>

<style>
	.analysis-form {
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
	.split-attestation {
		display: grid;
		gap: 8px;
		justify-items: start;
	}
	.split-attestation p {
		margin: 0;
	}
	.check {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
	}
	.check input {
		min-height: auto;
	}

	.command {
		flex: 1 1 24rem;
	}
	code,
	.command input {
		font-family: ui-monospace, monospace;
	}
	.run-id {
		overflow-wrap: anywhere;
	}
	.run-details,
	.analysis-metrics {
		display: grid;
		gap: 12px;
	}
	.analysis-metrics {
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 155px), 1fr));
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
