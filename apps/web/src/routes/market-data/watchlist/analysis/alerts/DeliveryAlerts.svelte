<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { strategyLabels } from '$lib/analysis-messages';
	import { passkeyErrorMessage, passkeyMessages, signInWithPasskey } from '$lib/passkey-ui';
	import { localDateTime, messages, number } from '$lib/ui';
	import {
		digestAlertMessages,
		discordAlertMessages,
		emailAlertDetails,
		emailAlertMessages,
		telegramAlertMessages,
		telegramChatIdLabel,
		watchlistAlertMessages,
		webhookAlertDetails,
		webhookAlertMessages
	} from './messages';
	import type { PageProps } from './$types';

	let {
		data,
		form,
		provider
	}: Pick<PageProps, 'data' | 'form'> & {
		provider: 'discord' | 'telegram' | 'email' | 'webhook';
	} = $props();
	let locale = $derived(data.locale);
	const channelMessages = {
		discord: discordAlertMessages,
		telegram: telegramAlertMessages,
		email: emailAlertMessages,
		webhook: webhookAlertMessages
	};
	const credentialFields = {
		discord: { name: 'webhookUrl', limit: 512 },
		telegram: { name: 'botToken', limit: 145 },
		email: { name: 'from', limit: 254 },
		webhook: { name: 'target', limit: 64 }
	} as const;
	let t = $derived(channelMessages[provider][locale]);
	let digestText = $derived(digestAlertMessages[locale]);
	let mock = $derived(watchlistAlertMessages[locale]);
	let ui = $derived(messages[locale]);
	let passkeys = $derived(passkeyMessages[locale]);
	let journal = $derived(data[provider]);
	let policy = $derived(journal?.policy);
	let selectedCadence = $derived(policy?.cadence ?? 'immediate');
	let cursor = $derived(data[`${provider}Cursor`]);
	let loadError = $derived(data[`${provider}LoadError`]);
	let settingsError = $derived(form?.[`${provider}SettingsError`]);
	let settingsNotice = $derived(form?.[`${provider}SettingsNotice`]);
	let journalError = $derived(form?.[`${provider}JournalError`]);
	let journalNotice = $derived(form?.[`${provider}JournalNotice`]);
	let verifying = $state(false);
	let verificationError = $state('');
	const route = '/market-data/watchlist/analysis/alerts';

	function historyQuery(cursor: string | null) {
		const query = new URLSearchParams();
		if (data.cursor !== null) query.set('cursor', data.cursor);
		for (const name of ['discord', 'telegram', 'email', 'webhook'] as const) {
			const value = name === provider ? cursor : data[`${name}Cursor`];
			if (value !== null) query.set(`${name}Cursor`, value);
		}
		if (data.digestChannel !== 'mock') query.set('digestChannel', data.digestChannel);
		if (data.digestCursor !== null) query.set('digestCursor', data.digestCursor);
		return query;
	}

	function historyPath(cursor: string | null) {
		const query = historyQuery(cursor);
		return query.size
			? (`${route}?${query}#${provider}-history` as const)
			: (`${route}#${provider}-history` as const);
	}

	function action(name: 'Save' | 'Remove' | 'Policy' | 'Advance') {
		const query = historyQuery(cursor);
		const anchor = `#${provider}-${name === 'Advance' ? 'history' : 'settings'}`;
		return query.size ? `?/${provider}${name}&${query}${anchor}` : `?/${provider}${name}${anchor}`;
	}

	function strategyLabel(strategy: string) {
		const labels = strategyLabels[locale];
		return Object.hasOwn(labels, strategy) ? labels[strategy as keyof typeof labels] : strategy;
	}

	function reasonLabel(reason: string) {
		if (Object.hasOwn(t.reasons, reason)) return t.reasons[reason as keyof typeof t.reasons];
		return Object.hasOwn(mock.reasons, reason)
			? mock.reasons[reason as keyof typeof mock.reasons]
			: mock.unknownReason;
	}

	async function verify() {
		verificationError = '';
		verifying = true;
		try {
			await signInWithPasskey();
			await invalidateAll();
		} catch (cause) {
			verificationError = passkeyErrorMessage(cause, locale);
		} finally {
			verifying = false;
		}
	}
</script>

{#snippet stamp(date: string)}
	<time datetime={date}>{localDateTime(date, 'Asia/Tokyo', locale)}</time>
{/snippet}

<div class="panel-stack delivery-panels">
	<section class="panel" id={`${provider}-settings`} aria-labelledby={`${provider}-settings-title`}>
		<div class="panel-head">
			<h2 id={`${provider}-settings-title`}>{t.settings}</h2>
			{#if policy}<span class="small muted">{policy.enabled ? t.enabled : t.paused}</span>{/if}
		</div>
		<div class="panel-body controls">
			{#if !data.deliveryHttpsReady}<p class="small muted">{t.httpsRequired}</p>{/if}
			{#if provider === 'email' && !data.emailBindingReady}
				<p class="small muted">{emailAlertDetails[locale].bindingRequired}</p>
			{/if}
			{#if provider === 'webhook'}
				{#if !data.webhookReceiverReady}
					<p class="small muted">{webhookAlertDetails[locale].bindingRequired}</p>
				{/if}
				{#if data.webhookOperatorTarget}
					<p class="small muted">
						{webhookAlertDetails[locale].operatorTarget}
						<code class="message-id">{data.webhookOperatorTarget}</code>
					</p>
				{/if}
				{#if data.webhook?.policy.configured && data.webhook.policy.targetMatches === false}
					<p class="small muted">{webhookAlertDetails[locale].targetChanged}</p>
				{/if}
			{/if}
			{#if settingsError}
				<p class="negative" role="alert">{t.errors[settingsError]}</p>
			{:else if settingsNotice}
				<p role="status">{t.notices[settingsNotice]}</p>
			{/if}
			{#if verificationError}<p class="negative" role="alert">{verificationError}</p>{/if}
			{#if !data.deliveryVaultReady}<p class="muted">{t.errors.vault_unavailable}</p>{/if}
			{#if policy}
				<p>{policy.configured ? t.configured : t.unconfigured}</p>
				{#if policy.activatedAt && policy.enabled}
					<p class="small muted">{t.activatedAt} {@render stamp(policy.activatedAt)}</p>
				{/if}
				{#if policy.rateLimitedUntil}
					<p class="small muted">{t.rateLimitedUntil} {@render stamp(policy.rateLimitedUntil)}</p>
				{/if}
				{#if data.deliveryFresh}
					{#if data.deliveryVaultReady}
						<form
							class="credential"
							method="post"
							action={action('Save')}
							autocomplete="off"
							use:enhance={({ formElement }) => {
								formElement.reset();
							}}
						>
							<label class="field">
								{t.credential}
								<input
									type="password"
									name={credentialFields[provider].name}
									maxlength={credentialFields[provider].limit}
									inputmode={provider === 'email' ? 'email' : undefined}
									autocapitalize={provider === 'email' || provider === 'webhook'
										? 'none'
										: undefined}
									autocomplete="off"
									spellcheck="false"
									aria-describedby={`${provider}-credential-help`}
									required
								/>
							</label>
							{#if provider === 'telegram'}
								<label class="field">
									{telegramChatIdLabel[locale]}
									<input
										type="password"
										name="chatId"
										maxlength="17"
										autocomplete="off"
										spellcheck="false"
										aria-describedby={`${provider}-credential-help`}
										required
									/>
								</label>
							{:else if provider === 'email'}
								<label class="field">
									{emailAlertDetails[locale].recipient}
									<input
										type="password"
										name="to"
										maxlength="254"
										inputmode="email"
										autocapitalize="none"
										autocomplete="off"
										spellcheck="false"
										aria-describedby={`${provider}-credential-help`}
										required
									/>
								</label>
							{:else if provider === 'webhook'}
								<label class="field">
									{webhookAlertDetails[locale].secret}
									<input
										type="password"
										name="secret"
										minlength="43"
										maxlength="43"
										autocapitalize="none"
										autocomplete="off"
										spellcheck="false"
										aria-describedby={`${provider}-credential-help`}
										required
									/>
								</label>
							{/if}
							<p class="small muted" id={`${provider}-credential-help`}>{t.credentialHelp}</p>
							<button class="button" type="submit"
								>{policy.configured ? t.replaceDestination : t.saveDestination}</button
							>
						</form>
					{/if}
					{#if policy.configured}
						<form class="actions" method="post" action={action('Remove')} use:enhance>
							<button class="button" type="submit">{t.removeDestination}</button>
							<p class="small muted">{t.pausedOnChange}</p>
						</form>
					{/if}
					<form class="policy" method="post" action={action('Policy')} use:enhance>
						<input type="hidden" name="credentialVersion" value={policy.credentialVersion} />
						<label class="check">
							<input
								type="checkbox"
								name="enabled"
								value="true"
								checked={policy.enabled}
								disabled={!policy.configured}
							/>
							{t.enable}
						</label>
						<label class="check">
							<input
								type="checkbox"
								name="sharingAllowed"
								value="true"
								checked={policy.sharingAllowed}
								aria-describedby={`${provider}-sharing`}
							/>
							{t.sharing}
						</label>
						<p class="small muted" id={`${provider}-sharing`}>{t.sharingDetails}</p>
						<div class="actions">
							<label class="field daily">
								{t.dailyLimit}
								<input
									type="number"
									name="dailyLimit"
									min="1"
									max={data.maximumDailyLimit}
									step="1"
									value={policy.dailyLimit}
									required
								/>
							</label>
							<label class="field">
								{digestText.cadence}
								<select
									name="cadence"
									bind:value={selectedCadence}
									aria-describedby={`${provider}-digest-schedule`}
								>
									<option value="immediate">{digestText.immediate}</option>
									<option value="daily_digest">{digestText.daily}</option>
								</select>
							</label>
							<button class="button" type="submit">{t.savePolicy}</button>
						</div>
						<p id={`${provider}-digest-schedule`} class="small muted">{digestText.schedule}</p>
					</form>
				{:else}
					<p class="small muted">{t.verify}</p>
					<div>
						<button class="button" type="button" disabled={verifying} onclick={verify}
							>{verifying ? passkeys.waiting : passkeys.refresh}</button
						>
					</div>
				{/if}
			{:else}
				<p class="muted">{t.errors.unavailable}</p>
			{/if}
		</div>
	</section>

	<section class="panel" id={`${provider}-history`} aria-labelledby={`${provider}-history-title`}>
		<div class="panel-head history-head">
			<h2 id={`${provider}-history-title`}>{t.history}</h2>
			<div class="actions">
				<form method="get" action={resolve(`${route}#${provider}-history`)}>
					{#each historyQuery(cursor) as [name, value] (name)}
						<input type="hidden" {name} {value} />
					{/each}
					<button class="button" type="submit">{t.refresh}</button>
				</form>
				{#if journal?.canAdvance && cursor === null && !loadError}
					<form method="post" action={action('Advance')} use:enhance>
						<button class="button" type="submit">{t.advance}</button>
					</form>
				{/if}
			</div>
		</div>
		{#if provider === 'email'}
			<p class="panel-body small muted">{emailAlertDetails[locale].acceptanceHelp}</p>
		{:else if provider === 'webhook'}
			<p class="panel-body small muted">{webhookAlertDetails[locale].acceptanceHelp}</p>
		{/if}
		{#if journalError}
			<p class="panel-body negative" role="alert">{t.errors[journalError]}</p>
		{:else if journalNotice}
			<p class="panel-body" role="status">{t.notices[journalNotice]}</p>
		{/if}
		{#if loadError}
			<p class="panel-body negative" role="alert">{t.errors[loadError]}</p>
		{:else if journal?.items.length}
			<!-- Give keyboard users a focus target for the horizontal scroll area. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="table-wrap" role="region" aria-label={t.pages} tabindex="0">
				<table class="table" aria-labelledby={`${provider}-history-title`}>
					<thead
						><tr>
							<th scope="col">{mock.signal}</th><th scope="col">{mock.published}</th><th scope="col"
								>{mock.state}</th
							>
							<th scope="col">{mock.reason}</th><th scope="col">{mock.attempts}</th>
						</tr></thead
					>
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
								</th>
								<td>{@render stamp(item.firstPublishedAt)}</td>
								<td>
									<strong
										>{item.status === 'uncertain'
											? t.uncertain
											: item.status === 'delivered'
												? t.delivered
												: mock.status[retrying ? 'retrying' : item.status]}</strong
									>
									{#if typeof item.digestId === 'number'}
										<div class="small muted">
											{digestText.grouped(number(item.digestId, locale))}
										</div>
									{/if}
									{#if retrying}
										<div class="small muted">{mock.retryAt} {@render stamp(item.availableAt)}</div>
									{:else if item.deliveredAt}
										<div class="small muted">{t.deliveredAt} {@render stamp(item.deliveredAt)}</div>
										{#if item.remoteMessageId}<div class="small muted">
												{t.messageId}
												<span class="message-id">{item.remoteMessageId}</span>
											</div>{/if}
									{/if}
								</td>
								<td
									>{item.status === 'uncertain'
										? t.uncertainHelp
										: item.reason
											? reasonLabel(item.reason)
											: '—'}</td
								>
								<td class="numeric">{number(item.attempts, locale)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else if journal}
			<p class="empty">{cursor ? t.emptyPage : t.empty}</p>
		{/if}
		{#if cursor || journal?.nextCursor}
			<nav class="panel-body actions" aria-label={t.pages}>
				{#if cursor}<a class="button" href={resolve(historyPath(null))}>{t.newest}</a>{/if}
				{#if journal?.nextCursor && !loadError}<a
						class="button"
						href={resolve(historyPath(journal.nextCursor))}>{t.older}</a
					>{/if}
			</nav>
		{/if}
	</section>
</div>

<style>
	.delivery-panels {
		margin-block-start: 12px;
	}
	.controls,
	.credential,
	.policy,
	.field {
		display: grid;
		gap: 8px;
	}
	.controls > p,
	form p,
	.actions > p {
		margin: 0;
	}
	.credential,
	.policy {
		justify-items: start;
	}
	.credential .field {
		width: min(100%, 38rem);
	}
	.policy {
		border-top: 1px solid var(--border);
		padding-top: 12px;
	}
	.actions,
	.history-head {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 12px;
		align-items: end;
	}
	.check {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
	}
	.check input {
		flex: 0 0 auto;
	}
	.field input,
	.field select {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
	}
	.daily input {
		width: 9ch;
	}
	.message-id {
		overflow-wrap: anywhere;
	}
	.table-wrap table {
		min-width: 43rem;
	}
</style>
