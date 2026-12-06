<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import {
		passkeyErrorMessage,
		passkeyMessages,
		registerPasskey,
		signInWithPasskey
	} from '$lib/passkey-ui';
	import '$lib/passkey-ui.css';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let t = $derived(passkeyMessages[data.locale]);
	let title = $derived(data.needsSetup ? t.setup : t.signIn);
	let setupKey = $state('');
	let label = $state('');
	let pending = $state(false);
	let ready = $state(false);
	let errorMessage = $state('');

	onMount(() => {
		ready = true;
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!ready || pending) return;
		pending = true;
		errorMessage = '';
		try {
			if (data.needsSetup) {
				await registerPasskey(label.trim(), setupKey.trim());
				setupKey = '';
			} else {
				await signInWithPasskey();
			}
			await goto(resolve('/'), { invalidateAll: true, replaceState: true });
		} catch (error) {
			errorMessage = passkeyErrorMessage(error, data.locale);
			await invalidateAll();
		} finally {
			pending = false;
		}
	}
</script>

<svelte:head><title>{title} · Trendivis</title></svelte:head>

<div class="passkey-page">
	<div class="page-heading"><h1>{title}</h1></div>
	<div class="panel panel-body">
		{#if data.needsSetup && !data.setupAvailable}
			<p>{t.setupUnavailable}</p>
		{:else}
			<form class="passkey-form" method="post" onsubmit={submit}>
				<p class="muted">{data.needsSetup ? t.setupDescription : t.signInDescription}</p>
				{#if data.needsSetup}
					<label class="passkey-field">
						{t.setupKey}
						<input
							type="password"
							bind:value={setupKey}
							autocomplete="off"
							spellcheck="false"
							required
							disabled={!ready || pending}
						/>
					</label>
					<label class="passkey-field">
						{t.label}
						<input bind:value={label} maxlength="80" disabled={!ready || pending} />
					</label>
				{/if}
				<button class="button primary" type="submit" disabled={!ready || pending}>
					{data.needsSetup ? t.register : t.signIn}
				</button>
			</form>
			<p class="passkey-status muted" role="status">{pending ? t.waiting : ''}</p>
			<p class="passkey-error" role="alert">{errorMessage}</p>
			{#if !data.needsSetup}
				<p class="backup-advice muted">{t.noAccess}</p>
			{/if}
		{/if}
	</div>
</div>

<style>
	.backup-advice {
		margin-block-start: 16px;
	}
</style>
