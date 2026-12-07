<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { localDateTime } from '$lib/ui';
	import { dailyRecoveryMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(dailyRecoveryMessages[locale]);
	let submitting = $state<string | null>(null);
	let replayAction = $derived(
		data.before ? `?/replay&${new URLSearchParams({ before: data.before })}` : '?/replay'
	);

	function historyPath(before?: string) {
		return before
			? (`/market-data/recovery?${new URLSearchParams({ before })}` as const)
			: '/market-data/recovery';
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a
	class="text-link breadcrumb"
	href={resolve(data.nativeEnabled ? '/market-data' : '/market-data?source=csv')}
>
	<Icon name="back" size={16} />
	{t.back}
</a>

<div class="page-heading">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
</div>

<section class="panel" aria-labelledby="recovery-history">
	<div class="panel-head">
		<h2 id="recovery-history">{t.history}</h2>
		<a class="text-link" href={resolve(historyPath(data.before))}>{t.refresh}</a>
	</div>
	<div class="panel-body collection-mode">
		<p>
			<span class="muted">{t.collectionMode}</span>
			<strong>{t.modes[data.mode]}</strong>
			{#if data.provider}<span>{t.providers[data.provider]}</span>{/if}
		</p>
		<p class="small muted">{t.modeDetails[data.mode]}</p>
		{#if form?.actionError}
			<p class="feedback negative" role="alert">{t.errors[form.actionError]}</p>
		{:else if form?.result}
			<p class="feedback" role="status">{t.results[form.result]}</p>
		{/if}
	</div>

	{#if data.failures.length === 0}
		<p class="empty">{data.before ? t.emptyPage : t.empty}</p>
	{:else}
		<ul class="failures" role="list">
			{#each data.failures as failure (`${failure.jobId}:${failure.generation}`)}
				{@const key = `${failure.jobId}:${failure.generation}`}
				{@const market = t.providers[failure.provider]}
				{@const recordedAt = new Date(failure.failedAt).toISOString()}
				<li>
					<dl class="failure-details">
						<div>
							<dt>{t.tradingDate}</dt>
							<dd>
								<time class="numeric" datetime={failure.sessionDate}>{failure.sessionDate}</time>
							</dd>
						</div>
						<div>
							<dt>{t.market}</dt>
							<dd>{market}</dd>
							<dd class="small muted">{t.modes[failure.mode]}</dd>
						</div>
						<div>
							<dt>{t.failure}</dt>
							<dd>{t.failures[failure.kind]}</dd>
							<dd class="small muted">
								{t.failedAt}
								<time datetime={recordedAt}>{localDateTime(recordedAt, 'Asia/Tokyo', locale)}</time>
							</dd>
						</div>
						<div>
							<dt>{t.status}</dt>
							<dd>{t.states[failure.state]}</dd>
							{#if failure.state === 'ready' && !failure.canReplay && data.mode !== 'disabled'}
								<dd class="small muted">{t.outsideScope}</dd>
							{/if}
						</div>
					</dl>
					{#if failure.canReplay}
						<form
							method="post"
							action={replayAction}
							use:enhance={() => {
								submitting = key;
								return async ({ update }) => {
									try {
										await update();
									} finally {
										submitting = null;
									}
								};
							}}
						>
							<input type="hidden" name="jobId" value={failure.jobId} />
							<input type="hidden" name="generation" value={failure.generation} />
							<button
								class="button primary"
								type="submit"
								aria-label={submitting === key
									? t.submitting
									: t.replayLabel(failure.sessionDate, market)}
								disabled={submitting !== null}
							>
								{submitting === key ? t.submitting : t.replay}
							</button>
						</form>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if data.before || data.next}
		<nav class="pagination" aria-label={t.pagination}>
			{#if data.before}<a class="button" href={resolve(historyPath())}>{t.firstPage}</a>{/if}
			{#if data.next}
				<a class="button" href={resolve(historyPath(data.next))} rel="next">{t.nextPage}</a>
			{/if}
		</nav>
	{/if}
</section>

<style>
	.breadcrumb {
		margin-bottom: 8px;
	}
	.collection-mode p + p {
		margin-top: 5px;
	}
	.collection-mode strong {
		margin-inline: 6px;
	}
	.collection-mode .feedback {
		margin-top: 12px;
	}
	.failures {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	.failures li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: start;
		gap: 16px;
		padding: 16px 18px;
		border-top: 1px solid var(--border);
	}
	.failure-details {
		display: grid;
		grid-template-columns: minmax(0, 0.72fr) minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 0.9fr);
		gap: 12px;
		margin: 0;
	}
	.failure-details dt {
		font-size: 12px;
		color: var(--muted);
	}
	.failure-details dd {
		margin: 2px 0 0;
	}
	.pagination {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		padding: 12px 18px;
		border-top: 1px solid var(--border);
	}
	@media (max-width: 980px) {
		.failures li {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	@media (max-width: 680px) {
		.failure-details {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 360px) {
		.panel-head {
			flex-wrap: wrap;
		}
	}
</style>
