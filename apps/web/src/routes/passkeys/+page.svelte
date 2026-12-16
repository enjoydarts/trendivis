<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import {
		passkeyErrorMessage,
		passkeyMessages,
		registerPasskey,
		removePasskey,
		signInWithPasskey,
		signOut
	} from '$lib/passkey-ui';
	import '$lib/passkey-ui.css';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let t = $derived(passkeyMessages[data.locale]);
	let date = $derived(
		new Intl.DateTimeFormat(data.locale, { dateStyle: 'medium', timeZone: 'UTC' })
	);
	let label = $state('');
	let pending = $state<'add' | 'remove' | 'verify' | 'logout' | null>(null);
	let ready = $state(false);
	let available = $derived(ready && pending === null);
	let statusMessage = $state('');
	let errorMessage = $state('');
	let onlyPasskey = $derived(data.credentials.length <= 1);

	onMount(() => {
		ready = true;
	});

	async function run(
		operation: NonNullable<typeof pending>,
		request: () => Promise<void>,
		success = ''
	) {
		if (!available) return;
		pending = operation;
		statusMessage = '';
		errorMessage = '';
		try {
			await request();
			if (operation === 'logout') {
				await goto(resolve('/login'), { invalidateAll: true, replaceState: true });
			}
			statusMessage = success;
		} catch (error) {
			errorMessage = passkeyErrorMessage(error, data.locale);
		} finally {
			try {
				if (operation !== 'logout') await invalidateAll();
			} finally {
				pending = null;
			}
		}
	}

	function add(event: SubmitEvent) {
		event.preventDefault();
		return run(
			'add',
			async () => {
				await registerPasskey(label.trim());
				label = '';
			},
			t.added
		);
	}

	function remove(id: string, name: string) {
		if (!window.confirm(t.confirmRemove(name))) return;
		return run('remove', () => removePasskey(id), t.removed);
	}
</script>

<svelte:head><title>{t.manage} · Trendivis</title></svelte:head>

<div class="passkey-page">
	<div class="page-heading research-page-header">
		<h1>{t.manage}</h1>
		<button
			class="button"
			type="button"
			disabled={!available}
			onclick={() => run('logout', signOut)}
		>
			{t.signOut}
		</button>
	</div>
	<section class="panel" aria-labelledby="registered-passkeys">
		<div class="panel-head">
			<h2 id="registered-passkeys" class="research-section-title">{t.registered}</h2>
		</div>
		<ul class="passkey-list">
			{#each data.credentials as credential (credential.id)}
				{@const name = credential.label || t.passkey}
				{@const createdAt = new Date(credential.createdAt)}
				<li>
					<div class="passkey-details">
						<strong>{name}</strong>
						<time class="muted" datetime={createdAt.toISOString()}>{date.format(createdAt)}</time>
					</div>
					<button
						class="button"
						type="button"
						disabled={onlyPasskey || !data.fresh || !available}
						aria-label={t.removePasskey(name)}
						aria-describedby={onlyPasskey
							? 'keep-passkey'
							: !data.fresh
								? 'verify-passkey'
								: undefined}
						onclick={() => remove(credential.id, name)}>{t.remove}</button
					>
				</li>
			{/each}
		</ul>
		{#if onlyPasskey}
			<p class="panel-body muted" id="keep-passkey">{t.lastPasskey}</p>
		{/if}
	</section>

	<section class="panel panel-body" aria-labelledby="passkey-action">
		{#if data.fresh}
			<form class="passkey-form" method="post" onsubmit={add}>
				<h2 id="passkey-action" class="research-section-title">{t.add}</h2>
				<p class="muted">{t.addDescription}</p>
				<label class="passkey-field">
					{t.label}
					<input bind:value={label} maxlength="80" disabled={!available} />
				</label>
				<button class="button primary" type="submit" disabled={!available}>{t.add}</button>
			</form>
		{:else}
			<div class="passkey-form">
				<h2 id="passkey-action" class="research-section-title">{t.refresh}</h2>
				<p class="muted" id="verify-passkey">{t.refreshDescription}</p>
				<button
					class="button primary"
					type="button"
					disabled={!available}
					onclick={() => run('verify', signInWithPasskey, t.verified)}>{t.refresh}</button
				>
			</div>
		{/if}
		<p class="passkey-status muted workspace-notice" role="status">
			{pending === 'remove'
				? t.removing
				: pending === 'logout'
					? t.signingOut
					: pending
						? t.waiting
						: statusMessage}
		</p>
		<p class="passkey-error workspace-notice" role="alert">{errorMessage}</p>
	</section>
</div>

<style>
	.passkey-list {
		margin: 0;
		padding: 0;
	}
	.passkey-list li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 12px 18px;
	}
	.passkey-list li + li {
		border-top: 1px solid var(--border);
	}
	.passkey-details {
		display: grid;
		overflow-wrap: anywhere;
	}
	.passkey-list + .panel-body {
		padding-block-start: 0;
	}
</style>
