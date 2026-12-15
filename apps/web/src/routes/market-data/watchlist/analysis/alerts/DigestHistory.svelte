<script lang="ts">
	import { resolve } from '$app/paths';
	import { localDateTime, number } from '$lib/ui';
	import { digestAlertMessages, watchlistAlertMessages } from './messages';
	import type { PageProps } from './$types';

	let { data }: Pick<PageProps, 'data'> = $props();
	let locale = $derived(data.locale);
	let t = $derived(digestAlertMessages[locale]);
	let watchlist = $derived(watchlistAlertMessages[locale]);
	let channel = $derived(data.digestChannel);
	let selectedChannel = $derived(channel);
	let journal = $derived(data.digest);
	let cursors = $derived({
		cursor: data.cursor,
		discordCursor: data.discordCursor,
		telegramCursor: data.telegramCursor,
		emailCursor: data.emailCursor,
		webhookCursor: data.webhookCursor
	});
	const route = '/market-data/watchlist/analysis/alerts';

	function historyPath(cursor: string | null) {
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(cursors)) {
			if (value !== null) query.set(key, value);
		}
		if (channel !== 'mock') query.set('digestChannel', channel);
		if (cursor !== null) query.set('digestCursor', cursor);
		return query.size
			? (`${route}?${query}#digest-history` as const)
			: (`${route}#digest-history` as const);
	}

	function statusLabel(status: string, reason: string | null, attempts: number) {
		if (status === 'delivered') return t.delivered[channel];
		if (status === 'pending' && attempts > 0) return t.status.retrying;
		if (status === 'suppressed' && reason === 'stale') return t.status.expired;
		if (status === 'suppressed' && reason === 'disabled') return t.status.canceled;
		return Object.hasOwn(t.status, status)
			? t.status[status as keyof typeof t.status]
			: t.unknownStatus;
	}

	function reasonLabel(reason: string) {
		return Object.hasOwn(t.reasons, reason)
			? t.reasons[reason as keyof typeof t.reasons]
			: t.unknownReason;
	}
</script>

<section class="panel digest-history" id="digest-history" aria-labelledby="digest-history-title">
	<div class="panel-head history-head">
		<h2 id="digest-history-title">{t.history}</h2>
		<form method="get" action={resolve(`${route}#digest-history`)} class="actions">
			{#each Object.entries(cursors) as [key, value] (key)}
				{#if value !== null}<input type="hidden" name={key} {value} />{/if}
			{/each}
			<label>
				{t.channel}
				<select name="digestChannel" bind:value={selectedChannel}>
					{#each Object.entries(t.channels).filter(([key]) => data.allowMock || key !== 'mock') as [key, label] (key)}
						<option value={key}>{label}</option>
					{/each}
				</select>
			</label>
			<button class="button" type="submit">{t.show}</button>
		</form>
	</div>
	{#if data.digestLoadError}
		<p class="panel-body negative" role="alert">{t.errors[data.digestLoadError]}</p>
	{:else if journal?.items.length}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div class="table-wrap" role="region" aria-label={t.table} tabindex="0">
			<table class="table" aria-labelledby="digest-history-title">
				<thead>
					<tr>
						<th scope="col">{t.day}</th>
						<th scope="col">{t.members}</th>
						<th scope="col">{watchlist.state}</th>
						<th scope="col">{watchlist.reason}</th>
						<th scope="col">{watchlist.attempts}</th>
					</tr>
				</thead>
				<tbody>
					{#each journal.items as batch (batch.id)}
						<tr>
							<th scope="row">
								<time datetime={batch.slotDay}>{batch.slotDay}</time>
								<div class="small muted">{t.id(number(batch.id, locale))}</div>
							</th>
							<td class="numeric">{number(batch.memberCount, locale)}</td>
							<td>
								<strong>{statusLabel(batch.status, batch.reason, batch.attempts)}</strong>
								{#if batch.status === 'pending' && batch.attempts > 0}
									<div class="small muted">
										{watchlist.retryAt}
										<time datetime={batch.availableAt}
											>{localDateTime(batch.availableAt, 'Asia/Tokyo', locale)}</time
										>
									</div>
								{:else if batch.deliveredAt}
									<div class="small muted">
										{channel === 'mock' ? t.mockDeliveredAt : t.acceptedAt}
										<time datetime={batch.deliveredAt}
											>{localDateTime(batch.deliveredAt, 'Asia/Tokyo', locale)}</time
										>
									</div>
								{/if}
								{#if batch.remoteMessageId}
									<div class="small muted">
										{t.receipt} <span class="receipt">{batch.remoteMessageId}</span>
									</div>
								{/if}
							</td>
							<td>{batch.reason ? reasonLabel(batch.reason) : '—'}</td>
							<td class="numeric">{number(batch.attempts, locale)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else if journal}
		<p class="empty">{data.digestCursor ? t.emptyPage : t.empty}</p>
	{/if}
	{#if data.digestCursor || journal?.nextCursor || data.digestLoadError === 'invalid_cursor'}
		<nav class="panel-body actions" aria-label={t.pages}>
			{#if data.digestCursor || data.digestLoadError === 'invalid_cursor'}
				<a class="button" href={resolve(historyPath(null))}>{t.newest}</a>
			{/if}
			{#if journal?.nextCursor && !data.digestLoadError}
				<a class="button" href={resolve(historyPath(journal.nextCursor))}>{t.older}</a>
			{/if}
		</nav>
	{/if}
</section>

<style>
	.digest-history {
		margin-block-start: 12px;
	}
	.history-head,
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px 12px;
	}
	label {
		display: grid;
		gap: 4px;
	}
	select {
		min-height: 44px;
		border: 1px solid var(--border);
		border-radius: 6px;
		padding-inline: 8px;
		background: var(--surface);
		color: var(--text);
	}
	.receipt {
		overflow-wrap: anywhere;
	}
	.table {
		min-width: 37rem;
	}
</style>
