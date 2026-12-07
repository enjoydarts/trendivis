<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { analysisMessages, runStatusKey } from '$lib/analysis-messages';
	import { passkeyErrorMessage, passkeyMessages, signInWithPasskey } from '$lib/passkey-ui';
	import type { PrivateRetentionPreview } from '$lib/server/v03/private-retention';
	import { localDateTime, messages, number, type Locale } from '$lib/ui';
	import {
		privateRetentionMessages,
		type PrivateRetentionFormError
	} from './private-retention-messages';

	let {
		preview,
		locale,
		fresh,
		error,
		purgeAction,
		cleanupAction,
		timezone = 'Asia/Tokyo'
	}: {
		preview: PrivateRetentionPreview;
		locale: Locale;
		fresh: boolean;
		error?: PrivateRetentionFormError;
		purgeAction: string;
		cleanupAction: string;
		timezone?: string;
	} = $props();
	let t = $derived(privateRetentionMessages[locale]);
	let a = $derived(analysisMessages[locale]);
	let ui = $derived(messages[locale]);
	let passkeys = $derived(passkeyMessages[locale]);
	let status = $derived(preview.retention);
	let verifying = $state(false);
	let verified = $state(false);
	let verifyError = $state('');
	let needsVerification = $derived(!fresh || (error === 'fresh_passkey_required' && !verified));

	async function verify() {
		verifying = true;
		verified = false;
		verifyError = '';
		try {
			await signInWithPasskey();
			await invalidateAll();
			verified = true;
		} catch (cause) {
			verifyError = passkeyErrorMessage(cause, locale);
		} finally {
			verifying = false;
		}
	}
</script>

{#snippet stamp(value: string)}
	<time datetime={value}>{localDateTime(value, timezone, locale)} {timezone}</time>
{/snippet}

<section class="panel" id="run-retention" aria-labelledby="run-retention-title">
	<div class="panel-head"><h2 id="run-retention-title">{t.title}</h2></div>
	<div class="panel-body retention">
		{#if error && (error !== 'fresh_passkey_required' || !verified)}
			<p role="alert" class="negative">{t.errors[error]}</p>
		{/if}
		{#if verifyError}<p class="negative" role="alert">{verifyError}</p>{/if}
		<dl class="retention-details">
			<div>
				<dt>{t.run}</dt>
				<dd><code>{preview.runKey}</code></dd>
			</div>
			<div>
				<dt>{t.market}</dt>
				<dd>{ui[preview.market]}</dd>
			</div>
			<div>
				<dt>{t.session}</dt>
				<dd><time datetime={preview.sessionDate}>{preview.sessionDate}</time></dd>
			</div>
			<div>
				<dt>{t.originalStatus}</dt>
				<dd>{a[runStatusKey[preview.runStatus]]}</dd>
			</div>
			<div>
				<dt>{t.attempts}</dt>
				<dd>{number(preview.attempts, locale)}</dd>
			</div>
			{#if preview.finishedAt}
				<div>
					<dt>{t.finished}</dt>
					<dd>{@render stamp(preview.finishedAt)}</dd>
				</div>
			{/if}
		</dl>
		{#if status}
			<p role="status">{t.status[status.state]}</p>
			<dl class="retention-details">
				<div>
					<dt>{t.requestedAt}</dt>
					<dd>{@render stamp(status.requestedAt)}</dd>
				</div>
				{#if status.completedAt}
					<div>
						<dt>{t.completedAt}</dt>
						<dd>{@render stamp(status.completedAt)}</dd>
					</div>
				{/if}
				{#if status.state !== 'metadata_only'}
					<div>
						<dt>{t.cleaned}</dt>
						<dd>{number(status.cleanedKeys, locale)}</dd>
					</div>
					{#if status.guardedKeys > 0}
						<div>
							<dt>{t.guards}</dt>
							<dd>{number(status.guardedKeys, locale)}</dd>
						</div>
					{/if}
				{/if}
			</dl>
			{#if status.guardedKeys > 0}<p class="muted">{t.guardsHint}</p>{/if}
			{#if status.state === 'pending'}
				<p>{status.lastError ? t.lastError : t.resumeHint}</p>
				{#if !needsVerification}
					<form method="post" action={cleanupAction}>
						<button class="button" type="submit">{t.advance}</button>
					</form>
				{/if}
			{/if}
		{:else if preview.canPurge && preview.previewHash}
			<p>{t.preview}</p>
			<p class="muted">{preview.covered ? t.covered : t.legacy}</p>
			{#if !needsVerification}
				<form method="post" action={purgeAction} class="confirmation">
					<input type="hidden" name="previewHash" value={preview.previewHash} />
					<p id="retention-confirmation-hint">
						{t.confirmHint} <code>{preview.confirmation}</code>
					</p>
					<label for="retention-confirmation">{t.confirmation}</label>
					<input
						id="retention-confirmation"
						name="confirmation"
						autocomplete="off"
						autocapitalize="none"
						spellcheck="false"
						aria-describedby="retention-confirmation-hint"
						maxlength="100"
						required
					/>
					<button class="button purge-button" type="submit">{t.purge}</button>
				</form>
			{/if}
		{:else if preview.reason}
			<p class="muted">{t.reasons[preview.reason]}</p>
		{/if}
		{#if needsVerification && (preview.canPurge || status?.state === 'pending')}
			<p class="muted">{t.verifyHint}</p>
			<div>
				<button class="button" type="button" disabled={verifying} onclick={verify}>
					{verifying ? passkeys.waiting : passkeys.refresh}
				</button>
			</div>
		{/if}
		<p class="small muted">{t.retained}</p>
	</div>
</section>

<style>
	.retention,
	.confirmation {
		display: grid;
		min-width: 0;
		gap: 10px;
	}
	.confirmation {
		justify-items: start;
	}
	p {
		margin: 0;
	}
	.retention-details {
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
		overflow-wrap: anywhere;
	}
	code {
		overflow-wrap: anywhere;
	}
	input {
		width: min(100%, 42rem);
		min-width: 0;
		min-height: 44px;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
		font-family: var(--mono, monospace);
	}
	.purge-button {
		color: var(--negative);
	}
</style>
