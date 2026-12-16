<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import Icon from '$lib/components/Icon.svelte';
	import PriceChart from '$lib/components/PriceChart.svelte';
	import {
		evidenceDescription,
		families,
		localDateTime,
		messages,
		number,
		percent,
		pricePercent,
		valueLabel
	} from '$lib/ui';
	import type { SignalDetailData } from '$lib/workbench';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let detail = $derived(data as SignalDetailData & typeof data);
	let signal = $derived(detail.signal);
	let locale = $derived(page.data.locale);
	let t = $derived(messages[locale]);
	let color = $derived(signal.direction === 'bullish' ? 'positive' : 'negative');
	let previewEvidence = $derived(
		signal.components
			.filter((item) => item.points > 0)
			.toSorted((a, b) => b.points - a.points)
			.slice(0, 3)
	);
</script>

<svelte:head><title>{signal.instrument.symbol} · {t.signalDetail} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve(`/signals?market=${signal.instrument.market}`)}
	><Icon name="back" size={15} />{t.backToSignals}</a
>
<div class="research-page-header page-heading detail-heading">
	<div>
		<div class="details-title">
			<h1>{signal.instrument.symbol}</h1>
			<span class={['direction', color]}>
				<Icon name={signal.direction === 'bullish' ? 'up' : 'down'} size={18} />{t[
					signal.direction
				]}
			</span>
		</div>
		<p>
			{instrumentName(signal.instrument, locale)} <span aria-hidden="true">·</span>
			{t[signal.instrument.market]} <span aria-hidden="true">·</span>
			{signal.instrument.currency}
		</p>
	</div>
	<div class="signal-date">
		<span class="muted small">{t.asOf}</span>
		<time datetime={signal.asOf}
			>{localDateTime(signal.asOf, signal.instrument.timezone, locale)}</time
		>
		<span class="muted small">{signal.instrument.timezone}</span>
	</div>
</div>

<PriceChart
	daily={detail.daily}
	weekly={detail.weekly}
	monthly={detail.monthly}
	session={signal.session}
	currency={signal.instrument.currency}
	{locale}
/>

<div class="data-layout">
	<div class="panel-stack">
		<section class="panel">
			<div class="panel-head">
				<div>
					<h2 class="research-section-title">{t.outcome}</h2>
					<p class="muted small">{t.outcomeHint}</p>
				</div>
			</div>
			{#if detail.outcomes.length}
				<div class="table-wrap">
					<table class="table outcomes">
						<thead
							><tr>
								<th scope="col">{t.horizon}</th>
								<th scope="col">{t.result}</th>
								<th scope="col" class="extra">{t.entry}</th>
								<th scope="col" class="extra">{t.exit}</th>
								<th scope="col">{t.priceChange}</th>
								<th scope="col">{t.directionChange}</th>
							</tr></thead
						>
						<tbody>
							{#each detail.outcomes as outcome (outcome.horizon)}
								<tr>
									<td>{outcome.horizon} <span class="muted">{t.sessions}</span></td>
									<td class={outcome.status === 'complete' ? 'positive' : 'muted'}
										>{t[outcome.status]}</td
									>
									<td class="numeric muted extra">{outcome.entrySession ?? '—'}</td>
									<td class="numeric muted extra">{outcome.exitSession ?? '—'}</td>
									<td class="numeric">{pricePercent(outcome.returnPct, locale, true)}</td>
									<td class="numeric">{pricePercent(outcome.directionalReturnPct, locale, true)}</td
									>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty">{t.insufficient}</p>
			{/if}
		</section>

		<section class="panel">
			<div class="panel-head"><h2 class="research-section-title">{t.backtest}</h2></div>
			<dl class="panel-body summary">
				<div>
					<dt>{t.samples}</dt>
					<dd>{number(detail.outcomeSummary.count, locale)}</dd>
				</div>
				<div>
					<dt>{t.outcomesPending}</dt>
					<dd>{number(detail.outcomeSummary.pending, locale)}</dd>
				</div>
				<div>
					<dt>{t.excluded}</dt>
					<dd>{number(detail.outcomeSummary.excluded, locale)}</dd>
				</div>
				<div>
					<dt>{t.mean}</dt>
					<dd>{pricePercent(detail.outcomeSummary.meanPct, locale, true)}</dd>
				</div>
				<div>
					<dt>{t.accuracy}</dt>
					<dd>{percent(detail.outcomeSummary.directionalAccuracy, locale)}</dd>
				</div>
				<div>
					<dt>{t.benchmark}</dt>
					<dd>{pricePercent(detail.outcomeSummary.meanBenchmarkExcessPct, locale, true)}</dd>
				</div>
			</dl>
			<details class="more-metrics">
				<summary>{t.moreMetrics}</summary>
				<dl class="panel-body summary">
					<div>
						<dt>{t.median}</dt>
						<dd>{pricePercent(detail.outcomeSummary.medianPct, locale, true)}</dd>
					</div>
					<div>
						<dt>{t.averageAdverse}</dt>
						<dd>{pricePercent(detail.outcomeSummary.meanMaePct, locale, true)}</dd>
					</div>
					<div>
						<dt>{t.averageFavorable}</dt>
						<dd>{pricePercent(detail.outcomeSummary.meanMfePct, locale, true)}</dd>
					</div>
					<div>
						<dt>{t.quartileRange}</dt>
						<dd>
							{pricePercent(detail.outcomeSummary.p25Pct, locale, true)} / {pricePercent(
								detail.outcomeSummary.p75Pct,
								locale,
								true
							)}
						</dd>
					</div>
				</dl>
			</details>
		</section>
	</div>

	<aside class="panel-stack">
		<section class="panel">
			<div class="panel-head">
				<h2 class="research-section-title">{t.scoreBreakdown}</h2>
				<span class="rule-label numeric" title={t.rule}>{signal.ruleVersion}</span>
			</div>
			<div class="panel-body">
				<div class="score-heading">
					<div class="score-number">
						<strong class={color}>{number(signal.score, locale)}</strong><span>/ 100</span>
					</div>
					<div class="coverage">
						<strong>{percent(signal.coverage, locale)}</strong><span>{t.coverage}</span>
					</div>
				</div>
				<p class="small muted score-description">{t.scoreHint}</p>
				<ol class="breakdown">
					{#each signal.components as item (item.evidenceId)}
						<li>
							<div class="family-heading">
								<b>{families[locale][item.family]}</b><span class="numeric"
									>{item.evaluable ? item.points : '—'} / {item.max}</span
								>
							</div>
							<div class="points-bar" aria-hidden="true">
								<span style:width={(item.points / (item.max || 1)) * 100 + '%'}></span>
							</div>
							<p class="small muted">{evidenceDescription(locale, item)}</p>
							<details class="evidence-detail">
								<summary>{t.evidenceDetails}</summary>
								<p class="muted small">
									<time datetime={item.asOf}
										>{localDateTime(item.asOf, signal.instrument.timezone, locale)}</time
									>
									· {signal.instrument.timezone}
								</p>
								<p class="muted small evidence-id">{item.evidenceId}</p>
								{#if Object.values(item.values).some((value) => value !== null)}
									<dl class="evidence-values numeric">
										{#each Object.entries(item.values).filter(([, value]) => value !== null) as [key, value] (key)}
											<div>
												<dt>{valueLabel(key, locale)}</dt>
												<dd>{number(value, locale, 2)}</dd>
											</div>
										{/each}
									</dl>
								{/if}
							</details>
						</li>
					{/each}
				</ol>
			</div>
		</section>

		<section class="panel">
			<div class="panel-head">
				<div>
					<h2 class="research-section-title">{t.notification}</h2>
					<p class="small muted">{t.previewHint}</p>
				</div>
			</div>
			<div class="panel-body notify">
				<p class={signal.notify ? 'positive' : 'muted'}>
					<strong>{signal.notify ? t.notifyEligible : t.notifySuppressed}</strong>
				</p>
				<p>
					<strong class="numeric">{signal.instrument.symbol}</strong> · {signal.instrument.market} ·
					<time datetime={signal.asOf}
						>{localDateTime(signal.asOf, signal.instrument.timezone, locale)}</time
					>
					· <span class="small">{signal.instrument.timezone}</span>
				</p>
				<p>
					<span class={color}>{t[signal.direction]}</span> · {t.score}
					{number(signal.score, locale)}/100 · {t.coverage}
					{percent(signal.coverage, locale)}
				</p>
				{#if previewEvidence.length}
					<ul>
						{#each previewEvidence as item (item.evidenceId)}<li>
								{evidenceDescription(locale, item)}
							</li>{/each}
					</ul>
				{:else}
					<p class="muted">{t.noEvidence}</p>
				{/if}
				<p class="muted">{t.researchHint}</p>
				<a class="text-link" href={resolve('/signals/[id]', { id: signal.id })}
					>{t.signalDetail}<Icon name="arrow" size={15} /></a
				>
			</div>
		</section>

		<section class="panel">
			<div class="panel-head"><h2 class="research-section-title">{t.dataQuality}</h2></div>
			<div class="panel-body">
				<p class="positive">{t.ready}</p>
				<p class="muted small revision">{signal.revision}</p>
			</div>
		</section>
	</aside>
</div>

<style>
	.breadcrumb {
		margin-bottom: 3px;
	}
	.detail-heading {
		margin-top: 0;
	}
	.details-title {
		display: flex;
		gap: 12px;
		align-items: center;
	}
	.signal-date {
		display: grid;
		text-align: right;
		font-size: 13px;
	}
	.score-heading {
		display: flex;
		justify-content: space-between;
		align-items: end;
		gap: 8px;
		margin-bottom: 9px;
	}
	.score-number {
		display: flex;
		gap: 6px;
		align-items: baseline;
		color: var(--muted);
		font-family: var(--mono);
		white-space: nowrap;
	}
	.score-number strong {
		font: 690 36px/1 var(--font);
		letter-spacing: -0.05em;
	}
	.coverage {
		display: grid;
		text-align: right;
	}
	.coverage span {
		color: var(--muted);
		font-size: 11px;
	}
	.rule-label {
		color: var(--muted);
		font-size: 11px;
		overflow-wrap: anywhere;
	}
	.breakdown {
		padding: 0;
		margin: 16px 0 0;
		list-style: none;
	}
	.breakdown li + li {
		margin-top: 11px;
	}
	.family-heading {
		display: flex;
		justify-content: space-between;
		gap: 4px;
		font-size: 12px;
	}
	.family-heading span {
		white-space: nowrap;
	}
	.points-bar {
		height: 4px;
		background: var(--border);
		border-radius: 99px;
		overflow: hidden;
		margin: 5px 0;
	}
	.points-bar span {
		display: block;
		height: 100%;
		background: var(--brand);
	}
	summary {
		cursor: pointer;
		color: var(--brand);
	}
	.evidence-detail {
		font-size: 11px;
	}
	.evidence-detail summary {
		min-height: 44px;
		align-content: center;
	}
	.evidence-id {
		overflow-wrap: anywhere;
		font-family: var(--mono);
	}
	.more-metrics {
		border-top: 1px solid var(--border);
	}
	.more-metrics > summary {
		padding: 13px 18px;
		color: var(--brand);
		font-size: 12px;
		min-height: 44px;
	}
	.evidence-values {
		display: flex;
		gap: 1px 8px;
		flex-wrap: wrap;
		margin: 4px 0 0;
		font-size: 10px;
		color: var(--muted);
	}
	.evidence-values div {
		display: inline-flex;
		gap: 3px;
	}
	.evidence-values dd {
		margin: 0;
		color: var(--text);
	}
	.notify {
		display: grid;
		gap: 8px;
		font-size: 12px;
	}
	.notify ul {
		margin: 0;
		padding-inline-start: 18px;
	}
	.notify a {
		justify-self: start;
	}
	.summary {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px;
		margin: 0;
	}
	.summary dt {
		color: var(--muted);
		font-size: 11px;
	}
	.summary dd {
		margin: 0;
		font-weight: 650;
		font-family: var(--mono);
	}
	.outcomes td {
		font-size: 12px;
	}
	.revision {
		overflow-wrap: anywhere;
	}
	@media (max-width: 767px) {
		.signal-date {
			text-align: left;
			grid-template-columns: auto auto;
			align-items: baseline;
			gap: 0 6px;
		}
		.signal-date span:last-child {
			grid-column: 2;
		}
		.extra {
			display: none;
		}
		.summary {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
