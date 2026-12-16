<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import { analysisMessages, strategyLabels } from '$lib/analysis-messages';
	import Icon from '$lib/components/Icon.svelte';
	import { localDateTime, messages, number } from '$lib/ui';
	import DeliveryAlerts from './DeliveryAlerts.svelte';
	import DigestHistory from './DigestHistory.svelte';
	import { digestAlertMessages, watchlistAlertMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(watchlistAlertMessages[locale]);
	let digestText = $derived(digestAlertMessages[locale]);
	let a = $derived(analysisMessages[locale]);
	let ui = $derived(messages[locale]);
	let journal = $derived(data.journal);
	let selectedCadence = $derived(journal?.cadence ?? 'immediate');
	const route = '/market-data/watchlist/analysis/alerts';
	const timeZone = 'Asia/Tokyo';

	function historyParams(cursor: string | null) {
		const query = new URLSearchParams();
		if (cursor !== null) query.set('cursor', cursor);
		if (data.discordCursor !== null) query.set('discordCursor', data.discordCursor);
		if (data.telegramCursor !== null) query.set('telegramCursor', data.telegramCursor);
		if (data.emailCursor !== null) query.set('emailCursor', data.emailCursor);
		if (data.webhookCursor !== null) query.set('webhookCursor', data.webhookCursor);
		if (data.digestChannel !== 'mock') query.set('digestChannel', data.digestChannel);
		if (data.digestCursor !== null) query.set('digestCursor', data.digestCursor);
		return query;
	}

	function historyQuery(cursor: string | null) {
		const query = historyParams(cursor);
		return query.size ? `&${query}` : '';
	}

	function historyPath(cursor: string | null): typeof route | `${typeof route}?${string}` {
		const query = historyParams(cursor);
		return query.size ? `${route}?${query}` : route;
	}

	function strategyLabel(strategy: string) {
		const labels = strategyLabels[locale];
		return Object.hasOwn(labels, strategy) ? labels[strategy as keyof typeof labels] : strategy;
	}

	function reasonLabel(reason: string) {
		return Object.hasOwn(t.reasons, reason)
			? t.reasons[reason as keyof typeof t.reasons]
			: t.unknownReason;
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
		<p>{t.description}</p>
	</div>
	<a class="text-link" href="#digest-history">{digestText.history}</a>
</div>

{#snippet stamp(date: string)}
	<time datetime={date}>{localDateTime(date, timeZone, locale)}</time>
{/snippet}

{#if data.loadError}
	<div class="panel panel-body controls">
		<p class="negative" role="alert">{t.errors[data.loadError]}</p>
		<div><a class="button" href={resolve(historyPath(null))}>{t.newest}</a></div>
	</div>
{:else if journal}
	<div class="panel-stack">
		<section class="panel" aria-labelledby="alert-settings">
			<div class="panel-head">
				<h2 id="alert-settings" class="research-section-title">{t.settings}</h2>
				<span class="small muted">{journal.enabled ? t.enabled : t.disabled}</span>
			</div>
			<div class="panel-body controls">
				<p class="small muted">{t.policy}</p>
				{#if form?.settingsError}
					<p class="negative" role="alert">{t.errors[form.settingsError]}</p>
				{:else if form?.settingsNotice}
					<p role="status">{t.notices[form.settingsNotice]}</p>
				{/if}
				<form
					class="actions"
					method="post"
					action={'?/settings' + historyQuery(data.cursor)}
					use:enhance
				>
					<label class="enable">
						<input type="checkbox" name="enabled" value="true" checked={journal.enabled} />
						{t.enable}
					</label>
					<label class="field">
						{t.dailyLimit}
						<input
							name="dailyLimit"
							type="number"
							min="1"
							max={data.maximumDailyLimit}
							step="1"
							required
							value={journal.dailyLimit}
						/>
					</label>
					<label class="field">
						{digestText.cadence}
						<select
							name="cadence"
							bind:value={selectedCadence}
							aria-describedby="mock-digest-schedule"
						>
							<option value="immediate">{digestText.immediate}</option>
							<option value="daily_digest">{digestText.daily}</option>
						</select>
					</label>
					<button class="button" type="submit">{t.save}</button>
				</form>
				<p id="mock-digest-schedule" class="small muted">{digestText.schedule}</p>
			</div>
		</section>

		<section class="panel" aria-labelledby="alert-history">
			<div class="panel-head history-head">
				<h2 id="alert-history" class="research-section-title">{t.journal}</h2>
				<div class="actions">
					<a class="button" href={resolve(historyPath(data.cursor))} data-sveltekit-reload>
						{t.refresh}
					</a>
					{#if journal.enabled && data.cursor === null}
						<form method="post" action={'?/advance' + historyQuery(data.cursor)} use:enhance>
							<button class="button" type="submit">{t.advance}</button>
						</form>
					{/if}
				</div>
			</div>
			{#if form?.journalError}
				<p class="panel-body negative" role="alert">{t.errors[form.journalError]}</p>
			{:else if form?.journalNotice}
				<p class="panel-body" role="status">{t.notices[form.journalNotice]}</p>
			{/if}
			{#if journal.items.length}
				<div class="table-wrap">
					<table class="table" aria-labelledby="alert-history">
						<thead>
							<tr>
								<th scope="col">{t.signal}</th>
								<th scope="col">{t.published}</th>
								<th scope="col">{t.state}</th>
								<th scope="col">{t.reason}</th>
								<th scope="col">{t.attempts}</th>
							</tr>
						</thead>
						<tbody>
							{#each journal.items as item (item.id)}
								{@const retrying = item.status === 'pending' && item.attempts > 0}
								<tr>
									<th scope="row">
										{item.payload?.symbol ?? item.instrumentId.replace(/^jquants:/, '')}
										<div class="small muted">
											{strategyLabel(item.strategyId)} · {item.direction === 'bull'
												? ui.bullish
												: ui.bearish}
										</div>
										{#if item.payload}
											<div class="small muted">
												{a.grade}
												{item.payload.grade} · {ui.score}
												{number(item.payload.score, locale, 1)}
												· {a.rank}
												{number(item.payload.rank, locale)}
											</div>
										{/if}
									</th>
									<td>{@render stamp(item.firstPublishedAt)}</td>
									<td>
										<strong>{t.status[retrying ? 'retrying' : item.status]}</strong>
										{#if typeof item.digestId === 'number'}
											<div class="small muted">
												{digestText.grouped(number(item.digestId, locale))}
											</div>
										{/if}
										{#if retrying}
											<div class="small muted">{t.retryAt} {@render stamp(item.availableAt)}</div>
										{:else if item.deliveredAt !== null}
											<div class="small muted">
												{t.deliveredAt}
												{@render stamp(item.deliveredAt)}
											</div>
										{/if}
									</td>
									<td>{item.reason ? reasonLabel(item.reason) : '—'}</td>
									<td class="numeric">{number(item.attempts, locale)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty">{data.cursor ? t.emptyPage : t.empty}</p>
			{/if}
			{#if data.cursor || journal.nextCursor}
				<nav class="panel-body actions" aria-label={t.pagination}>
					{#if data.cursor}<a class="button" href={resolve(historyPath(null))}>{t.newest}</a>{/if}
					{#if journal.nextCursor}
						<a class="button" href={resolve(historyPath(journal.nextCursor))}>{t.older}</a>
					{/if}
				</nav>
			{/if}
		</section>
	</div>
{/if}

<DeliveryAlerts provider="discord" {data} {form} />
<DeliveryAlerts provider="telegram" {data} {form} />
<DeliveryAlerts provider="email" {data} {form} />
<DeliveryAlerts provider="webhook" {data} {form} />
<DigestHistory {data} />

<style>
	.controls {
		display: grid;
		gap: 12px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px 12px;
	}
	.history-head {
		flex-wrap: wrap;
	}
	.enable {
		display: flex;
		align-items: center;
		min-height: 44px;
		gap: 8px;
	}
	.field {
		display: grid;
		gap: 4px;
	}
	.field input,
	.field select {
		width: 9ch;
		min-height: 38px;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
	}
</style>
