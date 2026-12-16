<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { number } from '$lib/ui';
	import { topixMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(topixMessages[locale]);
	let readiness = $derived(data.readiness);
	let run = $derived(data.run);
	let completeCoverage = $derived(
		readiness.state === 'ready' || readiness.state === 'missing_history'
	);
	let savedCount = $derived(
		readiness.state === 'storage_unavailable' || readiness.state === 'calendar_unavailable'
			? null
			: readiness.saved
	);
	let dateFormatter = $derived(
		new Intl.DateTimeFormat(locale, {
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23',
			timeZone: 'Asia/Tokyo'
		})
	);

	const route = '/market-data/topix';
	function label(map: Readonly<Record<string, string>>, key: string, fallback: string) {
		return Object.hasOwn(map, key) ? map[key] : fallback;
	}

	function planParams(runId: string, page: number) {
		const params = new URLSearchParams({ run: runId });
		if (page > 1) params.set('page', String(page));
		return params;
	}

	function planPath(runId: string, page: number) {
		return `${route}?${planParams(runId, page)}#topix-plan` as const;
	}

	function controlAction(action: 'pause' | 'resume', runId: string) {
		return `?/${action}&${planParams(runId, data.page)}#topix-plan`;
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data')}>
	<Icon name="back" size={16} />
	{t.back}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
</div>

{#snippet stamp(value: number | null)}
	{#if value !== null}
		{@const date = new Date(value)}
		<time datetime={date.toISOString()}>{dateFormatter.format(date)}</time>
	{:else}—{/if}
{/snippet}

{#snippet dateRange(from: string, to: string)}
	<time class="numeric" datetime={from}>{from}</time>
	{#if from !== to}
		– <time class="numeric" datetime={to}>{to}</time>{/if}
{/snippet}

<div class="panel-stack">
	<section class="panel" aria-labelledby="topix-readiness">
		<div class="panel-head">
			<h2 id="topix-readiness" class="research-section-title">{t.readiness}</h2>
			<span class="small muted">{t.nativeReadiness}</span>
		</div>
		<div class="panel-body section-body">
			<p class:positive={readiness.state === 'ready'} class:warning={readiness.state !== 'ready'}>
				{t.reasons[readiness.state]}
			</p>
			<dl class="metrics">
				<div>
					<dt>{t.anchor}</dt>
					<dd>
						{#if readiness.anchor}<time class="numeric" datetime={readiness.anchor}
								>{readiness.anchor}</time
							>{:else}—{/if}
					</dd>
				</div>
				<div>
					<dt>{t.range}</dt>
					<dd>
						{#if readiness.from && readiness.anchor}{@render dateRange(
								readiness.from,
								readiness.anchor
							)}{:else}—{/if}
					</dd>
				</div>
				<div>
					<dt>{t.expected}</dt>
					<dd class="numeric">{number(readiness.target, locale)}</dd>
				</div>
				<div>
					<dt>{t.saved}</dt>
					<dd class="numeric">{savedCount === null ? t.unverified : number(savedCount, locale)}</dd>
				</div>
				{#if completeCoverage}
					<div>
						<dt>{t.missing}</dt>
						<dd class="numeric">
							{number(Math.max(0, readiness.target - readiness.saved), locale)}
						</dd>
					</div>
				{/if}
			</dl>
		</div>
	</section>

	<section class="panel" aria-labelledby="topix-plan">
		<div class="panel-head">
			<h2 id="topix-plan" class="research-section-title">{t.plan}</h2>
			<span class="small muted">{t.mode} · <strong>{t.modes[data.mode]}</strong></span>
		</div>
		<div class="panel-body section-body">
			<p class="small muted">
				{data.mode === 'disabled'
					? t.modeDisabled
					: data.mode === 'fixture'
						? t.modeFixture
						: t.modeLive}
			</p>
			{#if form?.actionError}
				<p class="negative" role="alert">
					{label(t.errors, form.actionError, t.errors.unavailable)}
				</p>
			{/if}
			{#if run}
				<dl class="metrics">
					<div>
						<dt>{t.status}</dt>
						<dd>{t.statuses[run.status]} · {t.modes[run.mode]}</dd>
					</div>
					<div>
						<dt>{t.planKind}</dt>
						<dd>{t.planKinds[run.kind]}</dd>
					</div>
					<div>
						<dt>{t.anchor}</dt>
						<dd><time class="numeric" datetime={run.anchor}>{run.anchor}</time></dd>
					</div>
					<div>
						<dt>{t.verified}</dt>
						<dd class="numeric">
							{number(run.verifiedCount, locale)} / {number(run.sessionCount, locale)}
						</dd>
					</div>
					<div>
						<dt>{t.completedWindows}</dt>
						<dd class="numeric">
							{number(run.completeWindows, locale)} / {number(run.windowCount, locale)}
						</dd>
					</div>
					<div>
						<dt>{t.missingWindows}</dt>
						<dd class="numeric">{number(run.missingWindows, locale)}</dd>
					</div>
					<div>
						<dt>{t.failedWindows}</dt>
						<dd class="numeric">{number(run.failedWindows, locale)}</dd>
					</div>
					{#if data.activeRange}
						<div>
							<dt>{t.currentWindow}</dt>
							<dd>{@render dateRange(data.activeRange.from, data.activeRange.to)}</dd>
						</div>
					{/if}
					<div>
						<dt>{t.nextEligible}</dt>
						<dd>
							{@render stamp(
								run.status === 'running' && data.mode !== 'disabled' ? run.availableAt : null
							)}
						</dd>
					</div>
					<div>
						<dt>{t.updated}</dt>
						<dd>{@render stamp(run.updatedAt)}</dd>
					</div>
					{#if run.waitReason}
						<div>
							<dt>{t.waitReason}</dt>
							<dd>{label(t.reasonsByCode, run.waitReason, t.unknownReason)}</dd>
						</div>
					{/if}
				</dl>
			{:else}
				<p class="muted">{t.noPlan}</p>
			{/if}
			<div class="plan-actions">
				{#if readiness.anchor && data.canStart}
					<form method="post" action="?/start">
						<input type="hidden" name="anchor" value={readiness.anchor} />
						<button class="button primary" type="submit">{t.start}</button>
					</form>
				{:else if readiness.anchor && run && data.canRetry}
					<form method="post" action="?/retry">
						<input type="hidden" name="anchor" value={readiness.anchor} />
						<input type="hidden" name="runId" value={run.runId} />
						<button class="button primary" type="submit">{t.retry}</button>
					</form>
				{/if}
				{#if run}
					{#if data.mode !== 'disabled' && (run.status === 'paused' || run.status === 'running')}
						{@const operation = run.status === 'paused' ? 'resume' : 'pause'}
						<form method="post" action={controlAction(operation, run.runId)}>
							<input type="hidden" name="runId" value={run.runId} />
							<button class="button" class:primary={operation === 'resume'} type="submit"
								>{t[operation]}</button
							>
						</form>
					{/if}
					<a class="text-link" href={resolve(planPath(run.runId, data.page))} data-sveltekit-reload
						>{t.refresh}</a
					>
				{/if}
			</div>
		</div>
		{#if data.windows.length}
			<!-- Give keyboard users a focus target for the horizontal scroll area. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="table-wrap" role="region" aria-labelledby="topix-window-caption" tabindex="0">
				<table class="table windows">
					<caption id="topix-window-caption">{t.windows}</caption>
					<thead
						><tr>
							<th scope="col">{t.sessionDates}</th><th scope="col">{t.status}</th><th scope="col"
								>{t.received}</th
							>
							<th scope="col">{t.verified}</th><th scope="col">{t.attempts}</th><th scope="col"
								>{t.details}</th
							>
						</tr></thead
					>
					<tbody>
						{#each data.windows as window (window.ordinal)}
							<tr>
								<th scope="row">
									{@render dateRange(window.from, window.to)}
									{#if window.verifyOnly}<p class="muted small">{t.verifyOnly}</p>{/if}
								</th>
								<td
									>{window.verifyOnly && window.status === 'imported'
										? t.verificationQueued
										: t.statuses[window.status]}</td
								>
								<td class="numeric">{number(window.receivedDates.length, locale)}</td>
								<td class="numeric"
									>{number(window.verifiedDates.length, locale)} / {number(
										window.sessionDates.length,
										locale
									)}</td
								>
								<td class="numeric">{number(window.attempts, locale)}</td>
								<td
									>{window.reason
										? label(t.reasonsByCode, window.reason, t.windowReasonUnavailable)
										: '—'}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
		{#if run && data.pages > 1}
			<nav class="panel-body pagination" aria-label={t.pagination}>
				{#if data.page > 1}<a
						class="button"
						rel="prev"
						href={resolve(planPath(run.runId, data.page - 1))}>{t.previous}</a
					>{/if}
				<span class="small muted" aria-current="page"
					>{t.page(number(data.page, locale), number(data.pages, locale))}</span
				>
				{#if data.page < data.pages}<a
						class="button"
						rel="next"
						href={resolve(planPath(run.runId, data.page + 1))}>{t.next}</a
					>{/if}
			</nav>
		{/if}
	</section>
</div>

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.section-body {
		display: grid;
		gap: 14px;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 145px), 1fr));
		gap: 12px 16px;
		margin: 0;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 2px 0 0;
		font-size: 13px;
		font-weight: 650;
		overflow-wrap: anywhere;
	}
	.plan-actions,
	.pagination {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
	}
	.plan-actions:empty {
		display: none;
	}
	.windows {
		min-width: 650px;
	}
	.windows caption {
		text-align: start;
		padding: 9px 18px;
		font-weight: 650;
	}
	.windows tbody th {
		text-align: start;
	}
</style>
