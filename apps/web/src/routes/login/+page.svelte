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
	import Icon from '$lib/components/Icon.svelte';
	import type { PageProps } from './$types';

	const copy = {
		en: {
			setupDescription: 'Register a device passkey or a FIDO2 security key for the owner account.',
			setupKeyHint: 'Enter the value configured as AUTH_SETUP_KEY for this installation.',
			recovery: 'Trouble signing in?'
		},
		ja: {
			setupDescription:
				'管理者アカウントに、端末のパスキーまたは FIDO2 セキュリティキーを登録します。',
			setupKeyHint: 'Trendivis の初回設定で AUTH_SETUP_KEY に設定した値を入力してください。',
			recovery: 'サインインできない場合'
		}
	};

	let { data }: PageProps = $props();
	let t = $derived(passkeyMessages[data.locale]);
	let local = $derived(copy[data.locale]);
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
		if (!ready || pending || (data.needsSetup && (!data.setupAvailable || !setupKey.trim())))
			return;
		pending = true;
		errorMessage = '';
		try {
			if (data.needsSetup) {
				await registerPasskey(label.trim(), setupKey.trim());
				setupKey = '';
			} else {
				await signInWithPasskey();
			}
			// The server has already validated the complete path and its query string.
			await goto(resolve(...([data.returnTo ?? '/'] as Parameters<typeof resolve>)), {
				invalidateAll: true,
				replaceState: true
			});
		} catch (error) {
			errorMessage = passkeyErrorMessage(error, data.locale);
			await invalidateAll();
		} finally {
			pending = false;
		}
	}
</script>

<svelte:head><title>{title} · Trendivis</title></svelte:head>

<section class="login-card panel" aria-labelledby="login-title">
	<header class="login-heading research-page-header">
		<div class="login-icon"><Icon name="lock" size={23} /></div>
		<h1 id="login-title">{title}</h1>
		<p>{data.needsSetup ? local.setupDescription : t.signInDescription}</p>
	</header>

	{#if data.needsSetup && !data.setupAvailable}
		<p class="setup-unavailable">{t.setupUnavailable}</p>
	{:else}
		<form
			class="login-form research-filter-controls"
			method="post"
			autocomplete="off"
			onsubmit={submit}
		>
			{#if data.needsSetup}
				<div class="login-field">
					<label for="setup-key">{t.setupKey}</label>
					<input
						id="setup-key"
						type="password"
						bind:value={setupKey}
						autocomplete="off"
						spellcheck="false"
						aria-describedby="setup-key-hint"
						required
						disabled={!ready || pending}
					/>
					<p class="field-hint" id="setup-key-hint">{local.setupKeyHint}</p>
				</div>
				<div class="login-field">
					<label for="passkey-label">{t.label}</label>
					<input
						id="passkey-label"
						bind:value={label}
						autocomplete="off"
						maxlength="80"
						disabled={!ready || pending}
					/>
				</div>
			{/if}
			<button
				class="login-submit button primary"
				type="submit"
				disabled={!ready || pending || (data.needsSetup && !setupKey.trim())}
			>
				{data.needsSetup ? t.register : t.signIn}
				{#if pending}
					<span class="submit-spinner" aria-hidden="true"></span>
				{:else}
					<Icon name="arrow" size={18} />
				{/if}
			</button>
		</form>
		<p class="login-feedback muted" role="status">{pending ? t.waiting : ''}</p>
		<p class="login-feedback login-error" role="alert">{errorMessage}</p>

		{#if !data.needsSetup}
			<details class="login-recovery">
				<summary>{local.recovery}</summary>
				<p>{t.noAccess}</p>
			</details>
		{/if}
	{/if}
</section>

<style>
	.login-card {
		width: min(100%, 480px);
		min-width: 0;
		padding: clamp(22px, 5vw, 40px);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
	}
	.login-heading {
		display: grid;
		gap: 10px;
		margin-block-end: 28px;
	}
	.login-icon {
		display: grid;
		place-items: center;
		width: 48px;
		height: 48px;
		margin-block-end: 5px;
		border-radius: var(--radius);
		background: var(--brand-soft);
		color: var(--selected-text);
	}
	h1 {
		font-size: clamp(26px, 4vw, 34px);
		font-weight: 720;
		line-height: 1.2;
		text-wrap: balance;
	}
	.login-heading p,
	.login-recovery p {
		color: var(--muted);
		font-size: 15px;
		line-height: 1.6;
	}
	.login-form,
	.login-field {
		display: grid;
		min-width: 0;
	}
	.login-form {
		gap: 18px;
	}
	.login-field {
		gap: 7px;
	}
	label {
		font-size: 14px;
		font-weight: 650;
	}
	input {
		width: 100%;
		min-width: 0;
		min-height: 48px;
		padding: 10px 12px;
		border: 1px solid var(--border);
		border-radius: var(--control-radius);
		background: var(--bg);
		font-size: 16px;
	}
	input:focus {
		border-color: var(--brand);
	}
	.field-hint {
		color: var(--muted);
		font-size: 13px;
		line-height: 1.5;
	}
	.login-submit {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 9px;
		min-height: 48px;
		margin-block-start: 2px;
		padding: 10px 14px;
		border: 1px solid transparent;
		border-radius: var(--control-radius);
		background: var(--brand);
		color: var(--on-brand);
		font-size: 15px;
		font-weight: 700;
		transition: filter 140ms ease;
	}
	.login-submit:hover:not(:disabled) {
		filter: brightness(1.08);
	}
	.login-submit:disabled:not(:has(.submit-spinner)) {
		cursor: default;
	}
	.submit-spinner {
		width: 15px;
		height: 15px;
		border: 2px solid currentColor;
		border-inline-end-color: transparent;
		border-radius: 50%;
		animation: spin 0.9s linear infinite;
	}
	.login-feedback:empty {
		position: absolute;
	}
	.login-feedback:not(:empty) {
		margin-block-start: 12px;
		font-size: 14px;
	}
	.login-error {
		color: var(--negative);
	}
	.setup-unavailable {
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: var(--control-radius);
		background: var(--bg);
		color: var(--muted);
	}
	.login-recovery {
		margin-block-start: 20px;
		border-top: 1px solid var(--border);
	}
	.login-recovery summary {
		min-height: 44px;
		padding-block: 12px;
		color: var(--selected-text);
		font-weight: 650;
		cursor: pointer;
	}
	.login-recovery p {
		padding-block-end: 4px;
		font-size: 14px;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.login-submit {
			transition: none;
		}
		.submit-spinner {
			animation: none;
		}
	}
</style>
