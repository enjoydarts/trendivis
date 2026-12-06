<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import SignalTable from '$lib/components/SignalTable.svelte';
	import { localDateTime, messages, number, percent } from '$lib/ui';
	import type { DashboardData } from '$lib/workbench';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let dashboard = $derived(data as DashboardData & typeof data);
	let locale = $derived(page.data.locale);
	let t = $derived(messages[locale]);
	let running = $state(false);
	let monitored = $derived(dashboard.markets.reduce((sum, market) => sum + market.monitored, 0));
	let scanned = $derived(dashboard.markets.reduce((sum, market) => sum + market.succeeded, 0));
	let strong = $derived(dashboard.strongCount);
	let marketOptions = ['all', 'US', 'JP'] as const;
	let total = $derived(
		dashboard.markets.reduce(
			(count, market) => count + market.bullish + market.bearish + market.unchanged,
			0
		)
	);
</script>

<svelte:head><title>{t.marketOverview} · Trendivis</title></svelte:head>

<div class="page-heading">
	<div>
		<h1>{t.marketOverview}</h1>
		<p>{t.overviewHint}</p>
	</div>
	<form
		method="POST"
		action={dashboard.market === 'all' ? '?/scan' : '?/scan&market=' + dashboard.market}
		use:enhance={() => {
			running = true;
			return async ({ update }) => {
				try {
					await update();
				} finally {
					running = false;
				}
			};
		}}
	>
		<input type="hidden" name="market" value={dashboard.market} />
		<button class="button primary" disabled={running}>
			<Icon name="refresh" size={17} />{running ? t.scanning : t.runScan}
		</button>
	</form>
</div>

<div class="scan-toolbar">
	<nav class="segment" aria-label={t.market}>
		{#each marketOptions as market (market)}
			<a
				href={resolve(market === 'all' ? '/' : `/?market=${market}`)}
				aria-current={dashboard.market === market ? 'true' : undefined}>{t[market]}</a
			>
		{/each}
	</nav>
	{#if dashboard.markets.length}
		<div class="market-date">
			<Icon name="calendar" size={16} />
			{#each dashboard.markets as market (market.market)}
				<span><b>{market.market}</b> <time datetime={market.session}>{market.session}</time></span>
			{/each}
		</div>
	{/if}
</div>

{#if form?.scanned}
	<p class="status-message positive" role="status">{t.scanDone}</p>
{:else if form?.message}
	<p class="status-message warning" role="alert">{t.scanError}</p>
{/if}

<div class="metrics panel">
	<dl>
		<dt>{t.monitored}</dt>
		<dd class="metric-value">{number(monitored, locale)}</dd>
		<dd class="metric-note">{t.instruments}</dd>
	</dl>
	<dl>
		<dt>{t.succeeded}</dt>
		<dd class="metric-value">
			{number(scanned, locale)} <span class="metric-base">/ {number(monitored, locale)}</span>
		</dd>
		<dd class="metric-note">{t.scansCompleted}</dd>
	</dl>
	<dl>
		<dt>{t.strong}</dt>
		<dd class="metric-value positive">{number(strong, locale)}</dd>
		<dd class="metric-note">{t.score80}</dd>
	</dl>
	<dl>
		<dt>{t.aiQueue}</dt>
		<dd class="metric-value">{number(0, locale)}</dd>
		<dd class="metric-note">{t.disabled}</dd>
	</dl>
</div>

<div class="data-layout">
	<section class="panel">
		<div class="panel-head">
			<div>
				<h2>{t.latest}</h2>
				<p class="muted small">{t.closeData}</p>
			</div>
			<a
				class="text-link"
				href={resolve(
					dashboard.market === 'all' ? '/signals' : `/signals?market=${dashboard.market}`
				)}>{t.viewAll}<Icon name="arrow" size={15} /></a
			>
		</div>
		<SignalTable signals={dashboard.signals.slice(0, 8)} {locale} />
	</section>

	<aside class="panel-stack">
		<section class="panel">
			<div class="panel-head">
				<div>
					<h2>{t.breadth}</h2>
					<p class="muted small">{t.breadthHint}</p>
				</div>
			</div>
			<div class="panel-body">
				{#each dashboard.markets as market (market.market)}
					{@const count = market.bullish + market.unchanged + market.bearish}
					<div class="breadth-market">
						<div class="breadth-title">
							<h3>{t[market.market]}</h3>
							<span class="numeric muted small">{number(count, locale)}</span>
						</div>
						<div class="breadth-track" aria-hidden="true">
							{#if count}
								<span class="advance" style:--share={market.bullish}></span>
								<span class="even" style:--share={market.unchanged}></span>
								<span class="decline" style:--share={market.bearish}></span>
							{/if}
						</div>
						<div class="distribution">
							<span class="positive"
								><Icon name="up" size={13} />{t.bullish} <b>{market.bullish}</b></span
							>
							<span class="muted"
								><span aria-hidden="true">·</span>{t.unchanged} <b>{market.unchanged}</b></span
							>
							<span class="negative"
								><Icon name="down" size={13} />{t.bearish} <b>{market.bearish}</b></span
							>
						</div>
					</div>
				{/each}
				{#if !total}<p class="muted small">{t.noRun}</p>{/if}
			</div>
		</section>

		<section class="panel">
			<div class="panel-head">
				<h2>{t.runStatus}</h2>
				{#if dashboard.runId}<span class="run-state positive"
						><Icon name="check" size={15} />{t.runRecorded}</span
					>{/if}
			</div>
			<div class="panel-body">
				{#if dashboard.runId}
					{#each dashboard.markets as market (market.market)}
						<div class="status-market">
							<div class="breadth-title">
								<h3>{market.market} · {t[market.market]}</h3>
								<span class={market.stale ? 'warning small' : 'positive small'}
									>{market.stale ? t.stale : t.confirmed}</span
								>
							</div>
							<p class="muted small">
								<time datetime={market.asOf}
									>{localDateTime(market.asOf, market.timezone, locale)}</time
								>
								· {market.timezone}
							</p>
							<div class="progress-line">
								<progress
									value={market.succeeded}
									max={Math.max(market.monitored, 1)}
									aria-label={t[market.market] + ' ' + t.succeeded}
								></progress>
								<span class="numeric small"
									>{percent(
										market.monitored ? market.succeeded / market.monitored : 0,
										locale
									)}</span
								>
							</div>
							<p class="small muted">
								{t.succeeded}
								{market.succeeded}/{market.monitored} · {t.stale}
								{market.stale} · {t.pages}
								{market.pages}
							</p>
						</div>
					{/each}
					<div class="usage"><span>{t.calls}</span><strong class="numeric">0</strong></div>
				{:else}
					<p class="muted small">{t.noRun}</p>
				{/if}
			</div>
		</section>
	</aside>
</div>

<style>
	.scan-toolbar,
	.market-date {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 12px;
	}
	.scan-toolbar {
		justify-content: space-between;
		margin-bottom: 16px;
	}
	.market-date {
		color: var(--muted);
		font-size: 12px;
	}
	.market-date b {
		color: var(--text);
		margin-right: 3px;
	}
	.market-date time {
		font-family: var(--mono);
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		margin-bottom: 16px;
	}
	.metrics dl {
		margin: 0;
		padding: 15px 18px;
	}
	.metrics dl + dl {
		border-left: 1px solid var(--border);
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
		font-weight: 650;
	}
	.metric-value {
		margin: 4px 0 1px;
		font-size: 28px;
		line-height: 1.2;
		letter-spacing: -0.04em;
		font-weight: 690;
	}
	.metric-base {
		font-size: 16px;
		color: var(--muted);
		letter-spacing: -0.02em;
	}
	.metric-note {
		margin: 0;
		color: var(--muted);
		font-size: 11px;
	}
	.breadth-title,
	.usage {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	.breadth-market + .breadth-market,
	.status-market + .status-market {
		margin-top: 15px;
		padding-top: 13px;
		border-top: 1px solid var(--border);
	}
	.breadth-track {
		display: flex;
		overflow: hidden;
		border-radius: 20px;
		height: 7px;
		margin: 8px 0;
		background: var(--border);
	}
	.breadth-track span {
		flex-grow: var(--share);
	}
	.advance {
		background: var(--positive);
	}
	.even {
		background: var(--border);
	}
	.decline {
		background: var(--negative);
	}
	.distribution {
		display: flex;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 2px 7px;
		font-size: 11px;
	}
	.distribution span,
	.run-state {
		display: inline-flex;
		align-items: center;
		gap: 3px;
	}
	.run-state {
		font-size: 11px;
	}
	.progress-line {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-block: 5px;
	}
	progress {
		appearance: none;
		flex: 1;
		height: 6px;
		border: 0;
		border-radius: 99px;
		overflow: hidden;
		background: var(--border);
		accent-color: var(--brand);
	}
	progress::-webkit-progress-bar {
		background: var(--border);
	}
	progress::-webkit-progress-value {
		background: var(--brand);
	}
	progress::-moz-progress-bar {
		background: var(--brand);
	}
	.usage {
		margin-top: 15px;
		padding-top: 10px;
		border-top: 1px solid var(--border);
		font-size: 12px;
		color: var(--muted);
	}
	@media (max-width: 767px) {
		.metrics {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.metrics dl {
			padding: 13px 12px;
		}
		.metrics dl:nth-child(3) {
			border-left: 0;
		}
		.metrics dl:nth-child(n + 3) {
			border-top: 1px solid var(--border);
		}
		.market-date {
			gap: 7px;
		}
		.scan-toolbar {
			gap: 8px;
		}
		.text-link {
			font-size: 12px;
		}
	}
</style>
