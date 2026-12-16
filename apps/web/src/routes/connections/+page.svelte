<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import { passkeyErrorMessage, passkeyMessages, signInWithPasskey } from '$lib/passkey-ui';
	import type { previewMarketHistory } from '@trendivis/providers';
	import type { PageProps } from './$types';

	type Summary = Awaited<ReturnType<typeof previewMarketHistory>>;
	type Provider = Summary['provider'];
	type Action =
		| { action: 'save'; apiKey: string }
		| { action: 'remove' }
		| { action: 'check'; symbol: string; from: string; to: string };
	type Operation = Action['action'] | 'verify';
	type LogoSettings = {
		logoDev?: { configured: boolean; source: 'database' | 'environment' | 'none' };
	};

	const providerNames = { jquants: 'J-Quants', eodhd: 'EODHD' } as const;
	const sampleSymbols = { jquants: '7203', eodhd: 'AAPL.US' } as const;
	const enErrors = {
		invalid_request: 'Check your entries and try again.',
		provider_invalid_request: 'The provider could not use this symbol or date range.',
		provider_authentication: 'The provider rejected access. Check your API key and plan.',
		provider_invalid_response: 'The provider returned unusable data. Check the symbol and dates.',
		provider_http_error: 'The provider returned an error. Check your plan and available dates.',
		provider_transport_error: 'The provider could not be reached. Try again later.',
		provider_rate_limited: 'The provider rate limit was reached. Try again later.',
		provider_budget_exhausted: 'The check used up its request limit. Try a shorter date range.',
		vault_unavailable:
			'API key storage is unavailable. Check the installation’s encryption settings.',
		provider_not_configured: 'Save an API key for this provider before checking its connection.',
		fresh_passkey_required: 'Verify with your passkey to change a saved API key.',
		authentication_required: 'Sign in with your passkey and try again.',
		invalid_origin: 'Open Trendivis at its configured URL and try again.'
	};
	const jaErrors: typeof enErrors = {
		invalid_request: '入力内容を確認して再試行してください。',
		provider_invalid_request:
			'プロバイダーが指定の銘柄コードまたは日付範囲を受け付けませんでした。',
		provider_authentication:
			'プロバイダーがアクセスを拒否しました。APIキーと契約プランを確認してください。',
		provider_invalid_response:
			'プロバイダーから有効なデータを取得できませんでした。銘柄コードと日付を確認してください。',
		provider_http_error:
			'プロバイダーがエラーを返しました。契約プランと取得可能な期間を確認してください。',
		provider_transport_error:
			'プロバイダーに接続できませんでした。時間をおいて再試行してください。',
		provider_rate_limited:
			'プロバイダーのリクエスト上限に達しました。時間をおいて再試行してください。',
		provider_budget_exhausted:
			'この確認のリクエスト上限に達しました。日付範囲を短くして再試行してください。',
		vault_unavailable: 'APIキーの保存機能を利用できません。暗号化の設定を確認してください。',
		provider_not_configured: 'このプロバイダーのAPIキーを保存してから接続を確認してください。',
		fresh_passkey_required: '保存したAPIキーを変更するには、パスキーで本人確認を行ってください。',
		authentication_required: 'パスキーでサインインして再試行してください。',
		invalid_origin: '設定済みのURLで Trendivis を開き直してください。'
	};
	const copy = {
		en: {
			title: 'Market data connection',
			description: 'Manage API keys and check access to daily prices.',
			setup: 'Enable passkey sign-in',
			setupInstructions: 'Set up passkey sign-in for this installation to manage API keys.',
			vaultSetup: 'Set up encryption for API keys',
			vaultInstructions:
				'An installation-level encryption key is required to save provider credentials.',
			setupGuide: 'Trendivis setup guide',
			javascript: 'Enable JavaScript to manage and check connections.',
			provider: 'Data provider',
			credentials: 'API credentials',
			logoTitle: 'Logo.dev logos',
			logoDescription:
				'Add company logos to research pages with a Logo.dev publishable key. The key is safe to expose in your browser.',
			logoKey: 'Logo.dev publishable key',
			logoKeyHelp: 'Use a publishable key beginning with pk_. A secret key will not work here.',
			logoConfigured: 'Logo.dev key saved',
			logoUnconfigured: 'No Logo.dev key saved',
			logoSave: 'Save Logo.dev key',
			logoReplace: 'Replace Logo.dev key',
			logoRemove: 'Delete Logo.dev key',
			logoSaved: 'Logo.dev key saved.',
			logoSaving: 'Saving Logo.dev key…',
			logoRemoved: 'Logo.dev key deleted.',
			logoInvalid: 'Enter a Logo.dev publishable key that begins with pk_.',
			configured: 'API key saved',
			unconfigured: 'No API key saved',
			save: 'Save API key',
			replace: 'Replace API key',
			remove: 'Delete API key',
			confirmRemove: (name: string) => 'Delete the saved API key for ' + name + '?',
			saving: 'Saving API key…',
			removing: 'Deleting API key…',
			saved: 'API key saved.',
			removed: 'API key deleted.',
			verifyHelp: 'Verify with a passkey before saving, replacing, or deleting an API key.',
			checkTitle: 'Check saved connection',
			symbol: 'Symbol',
			start: 'Start date',
			end: 'End date (optional)',
			dates:
				'Leave the end date blank to check one day. Choose up to 31 calendar days within your plan’s data coverage.',
			invalidDates: 'Enter one symbol and a date range of up to 31 calendar days.',
			key: 'API key',
			keyHelp: 'Trendivis encrypts the key before storing it.',
			submit: 'Check connection',
			checking: 'Checking connection…',
			complete: 'Connection check complete.',
			failure: 'The request could not be completed. Try again.',
			result: 'Check result',
			instrument: 'Instrument',
			currency: 'Currency',
			requests: 'Provider requests',
			bars: 'Daily bars',
			rawVolumeBars: 'Bars with raw volume',
			sessions: 'Trading dates returned',
			observedAt: 'Latest data availability (UTC)',
			noBars:
				'No daily prices were returned for the selected dates. Check trading days and your plan’s coverage.',
			errors: enErrors
		},
		ja: {
			title: '市場データ接続',
			description: 'APIキーを管理し、日足データの取得を確認します。',
			setup: 'パスキーによるサインインを有効にする',
			setupInstructions:
				'APIキーを管理するには、Trendivis でパスキーによるサインインを設定してください。',
			vaultSetup: 'APIキーの暗号化を設定する',
			vaultInstructions:
				'プロバイダーのAPIキーを保存するには、Trendivis の環境に暗号化キーを設定してください。',
			setupGuide: 'Trendivis の設定ガイド',
			javascript: '接続の管理と確認には JavaScript を有効にしてください。',
			provider: 'データプロバイダー',
			credentials: 'APIキーの管理',
			logoTitle: 'Logo.dev の会社ロゴ',
			logoDescription:
				'公開キーを設定すると、銘柄一覧や銘柄詳細に Logo.dev の会社ロゴを表示します。このキーはブラウザーで使う公開キーです。',
			logoKey: 'Logo.dev 公開キー',
			logoKeyHelp: 'pk_ で始まる公開キーを入力してください。秘密キーは使用できません。',
			logoConfigured: 'Logo.dev キーを保存済み',
			logoUnconfigured: 'Logo.dev キー未保存',
			logoSave: 'Logo.dev キーを保存',
			logoReplace: 'Logo.dev キーを置き換え',
			logoRemove: 'Logo.dev キーを削除',
			logoSaved: 'Logo.dev キーを保存しました。',
			logoSaving: 'Logo.dev キーを保存しています…',
			logoRemoved: 'Logo.dev キーを削除しました。',
			logoInvalid: 'pk_ で始まる Logo.dev 公開キーを入力してください。',
			configured: 'APIキーを保存済み',
			unconfigured: '未保存',
			save: 'APIキーを保存',
			replace: 'APIキーを置き換える',
			remove: 'APIキーを削除',
			confirmRemove: (name: string) => name + ' の保存済みAPIキーを削除しますか？',
			saving: 'APIキーを保存しています…',
			removing: 'APIキーを削除しています…',
			saved: 'APIキーを保存しました。',
			removed: 'APIキーを削除しました。',
			verifyHelp: 'APIキーを保存・変更・削除する前に、パスキーで本人確認を行ってください。',
			checkTitle: '保存済みの接続を確認',
			symbol: '銘柄コード',
			start: '開始日',
			end: '終了日（任意）',
			dates:
				'1日分を確認するには終了日を空欄にします。契約プランで取得可能な期間内で、最長31日間を指定できます。',
			invalidDates: '銘柄コードを1件入力し、31日以内の日付範囲を指定してください。',
			key: 'APIキー',
			keyHelp: 'APIキーは暗号化して保存します。',
			submit: '接続を確認',
			checking: '接続を確認しています…',
			complete: '接続確認が完了しました。',
			failure: '操作を完了できませんでした。再試行してください。',
			result: '確認結果',
			instrument: '銘柄',
			currency: '通貨',
			requests: 'プロバイダーへのリクエスト数',
			bars: '日足の件数',
			rawVolumeBars: '元の出来高がある日足の件数',
			sessions: '取得した取引日',
			observedAt: '最新のデータ利用可能時刻（UTC）',
			noBars:
				'指定した期間の日足データは0件でした。取引日と契約プランで取得可能な期間を確認してください。',
			errors: jaErrors
		}
	};

	let { data }: PageProps = $props();
	const logoConfig = $derived(
		(data as PageProps['data'] & LogoSettings).logoDev ?? {
			configured: false as const,
			source: 'none' as const
		}
	);
	let t = $derived(copy[data.locale]);
	let passkeys = $derived(passkeyMessages[data.locale]);
	let dateTime = $derived(
		new Intl.DateTimeFormat(data.locale, {
			dateStyle: 'medium',
			timeStyle: 'short',
			timeZone: 'UTC'
		})
	);
	let provider = $state<Provider>('jquants');
	let symbol = $state('');
	let from = $state('');
	let to = $state('');
	let apiKey = $state('');
	let logoApiKey = $state('');
	let logoPending = $state(false);
	let logoStatus = $state('');
	let logoError = $state('');
	let ready = $state(false);
	let pending = $state<Operation | null>(null);
	let status = $state('');
	let errorCode = $state('');
	let formError = $state('');
	let needsVerification = $state(false);
	let result = $state.raw<Summary | null>(null);
	let configured = $derived(data.connections[provider].configured);
	let errorMessage = $derived.by(() => {
		if (!errorCode) return formError;
		if (Object.hasOwn(t.errors, errorCode)) return t.errors[errorCode as keyof typeof enErrors];
		return t.failure;
	});
	let available = $derived(ready && pending === null && data.vaultReady && data.signedIn);
	let fresh = $derived(data.fresh && !needsVerification);
	let progress = $derived({
		save: t.saving,
		remove: t.removing,
		check: t.checking,
		verify: passkeys.waiting
	});

	onMount(() => {
		ready = true;
	});

	function resetFeedback() {
		status = '';
		errorCode = '';
		formError = '';
	}

	function selectProvider() {
		apiKey = '';
		symbol = '';
		result = null;
		resetFeedback();
	}

	async function send(action: Action) {
		pending = action.action;
		resetFeedback();
		result = null;

		try {
			const response = await fetch(resolve('/api/v1/market-connection'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				cache: 'no-store',
				body: JSON.stringify({ ...action, provider })
			});
			if (!response.ok) {
				const failure = (await response.json()) as { error?: { code?: string } };
				errorCode = failure.error?.code || 'unknown';
				if (errorCode === 'fresh_passkey_required') needsVerification = true;
				if (errorCode === 'provider_not_configured') await invalidateAll();
				return;
			}

			if (action.action === 'check') {
				result = (await response.json()) as Summary;
				status = t.complete;
			} else {
				const confirmation = (await response.json()) as { ok?: boolean } | null;
				if (confirmation?.ok !== true) throw new Error('Invalid credential update response');
				await invalidateAll();
				status = action.action === 'save' ? t.saved : t.removed;
			}
		} catch {
			errorCode = 'unknown';
		} finally {
			pending = null;
		}
	}

	function save(event: SubmitEvent) {
		event.preventDefault();
		if (!available || !fresh) return;
		const key = apiKey;
		apiKey = '';
		return send({ action: 'save', apiKey: key });
	}

	function remove() {
		if (
			!available ||
			!fresh ||
			!configured ||
			!window.confirm(t.confirmRemove(providerNames[provider]))
		)
			return;
		apiKey = '';
		return send({ action: 'remove' });
	}

	function check(event: SubmitEvent) {
		event.preventDefault();
		if (!available || !configured) return;

		const end = to || from;
		const day = 86_400_000;
		if (!symbol.trim() || !from || end < from || Date.parse(end) - Date.parse(from) > 30 * day) {
			resetFeedback();
			result = null;
			formError = t.invalidDates;
			return;
		}
		return send({ action: 'check', symbol: symbol.trim(), from, to: end });
	}

	async function verify() {
		if (!available) return;
		pending = 'verify';
		resetFeedback();

		try {
			await signInWithPasskey();
			await invalidateAll();
			needsVerification = false;
			status = passkeys.verified;
		} catch (error) {
			formError = passkeyErrorMessage(error, data.locale);
		} finally {
			pending = null;
		}
	}

	async function saveLogoKey(event: SubmitEvent) {
		event.preventDefault();
		const key = logoApiKey.trim();
		logoStatus = '';
		logoError = '';
		if (!key.startsWith('pk_') || key.length <= 3 || key.length > 512) {
			logoError = t.logoInvalid;
			return;
		}
		logoPending = true;
		try {
			const response = await fetch('/api/v1/logo-dev-connection', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				cache: 'no-store',
				body: JSON.stringify({ action: 'save', apiKey: key })
			});
			if (!response.ok) {
				const failure = (await response.json()) as { error?: { code?: string } };
				logoError =
					failure.error?.code === 'fresh_passkey_required'
						? t.errors.fresh_passkey_required
						: failure.error?.code === 'authentication_required'
							? t.errors.authentication_required
							: t.failure;
				return;
			}
			const confirmation = (await response.json()) as { ok?: boolean } | null;
			if (confirmation?.ok !== true) throw new Error('Invalid Logo.dev credential response');
			logoApiKey = '';
			await invalidateAll();
			logoStatus = t.logoSaved;
		} catch {
			logoError = t.failure;
		} finally {
			logoPending = false;
		}
	}

	async function removeLogoKey() {
		logoPending = true;
		logoStatus = '';
		logoError = '';
		try {
			const response = await fetch('/api/v1/logo-dev-connection', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				cache: 'no-store',
				body: JSON.stringify({ action: 'remove' })
			});
			if (!response.ok) {
				const failure = (await response.json()) as { error?: { code?: string } };
				logoError =
					failure.error?.code === 'fresh_passkey_required'
						? t.errors.fresh_passkey_required
						: failure.error?.code === 'authentication_required'
							? t.errors.authentication_required
							: t.failure;
				return;
			}
			const confirmation = (await response.json()) as { ok?: boolean } | null;
			if (confirmation?.ok !== true) throw new Error('Invalid Logo.dev credential response');
			await invalidateAll();
			logoStatus = t.logoRemoved;
		} catch {
			logoError = t.failure;
		} finally {
			logoPending = false;
		}
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<div class="connection-page">
	<header class="page-heading research-page-header">
		<div>
			<h1>{t.title}</h1>
			<p>{t.description}</p>
		</div>
	</header>

	{#if !data.passkeyEnabled}
		<section class="panel panel-body availability" aria-labelledby="connection-availability">
			<h2 id="connection-availability" class="research-section-title">{t.setup}</h2>
			<p class="muted">{t.setupInstructions}</p>
			<a
				class="text-link"
				href="https://github.com/enjoydarts/trendivis#owner-sign-in-with-passkeys"
			>
				{t.setupGuide}
			</a>
		</section>
	{:else if !data.signedIn || errorCode === 'authentication_required'}
		<section class="panel panel-body availability">
			<a class="button primary" href={resolve('/login')}>{passkeys.signIn}</a>
		</section>
	{:else if !data.vaultReady}
		<section class="panel panel-body availability" aria-labelledby="connection-availability">
			<h2 id="connection-availability" class="research-section-title">{t.vaultSetup}</h2>
			<p class="muted">{t.vaultInstructions}</p>
			<a
				class="text-link"
				href="https://github.com/enjoydarts/trendivis#save-market-data-credentials"
			>
				{t.setupGuide}
			</a>
		</section>
	{:else}
		<div class="provider-selection">
			<label>
				{t.provider}
				<select bind:value={provider} onchange={selectProvider} disabled={!available}>
					<option value="jquants">J-Quants</option>
					<option value="eodhd">EODHD</option>
				</select>
			</label>
		</div>

		<section class="panel" aria-labelledby="connection-credentials">
			<div class="panel-head">
				<h2 id="connection-credentials" class="research-section-title">{t.credentials}</h2>
				<span class="muted">{configured ? t.configured : t.unconfigured}</span>
			</div>
			<div class="panel-body">
				{#if fresh}
					<form method="post" autocomplete="off" onsubmit={save}>
						<fieldset disabled={!available}>
							<div>
								<label>
									{t.key}
									<input
										type="password"
										bind:value={apiKey}
										maxlength="512"
										autocomplete="off"
										spellcheck="false"
										aria-describedby="connection-key"
										required
									/>
								</label>
								<p id="connection-key" class="muted field-hint">{t.keyHelp}</p>
							</div>
							<div class="credential-actions">
								<button class="button primary" type="submit">
									{configured ? t.replace : t.save}
								</button>
								{#if configured}
									<button class="button" type="button" onclick={remove}>{t.remove}</button>
								{/if}
							</div>
						</fieldset>
					</form>
				{:else}
					<p class="muted">{t.verifyHelp}</p>
					<button class="button verify" type="button" disabled={!available} onclick={verify}>
						{passkeys.refresh}
					</button>
				{/if}
				<noscript><p class="field-hint">{t.javascript}</p></noscript>
			</div>
		</section>

		<section class="panel" aria-labelledby="connection-check">
			<div class="panel-head">
				<h2 id="connection-check" class="research-section-title">{t.checkTitle}</h2>
			</div>
			<div class="panel-body">
				{#if configured}
					<form method="post" onsubmit={check}>
						<fieldset disabled={!available}>
							<label>
								{t.symbol}
								<input
									bind:value={symbol}
									placeholder={sampleSymbols[provider]}
									autocapitalize="characters"
									spellcheck="false"
									required
								/>
							</label>
							<div>
								<div class="field-grid">
									<label>
										{t.start}
										<input
											type="date"
											bind:value={from}
											aria-describedby="connection-dates"
											required
										/>
									</label>
									<label>
										{t.end}
										<input
											type="date"
											bind:value={to}
											min={from}
											aria-describedby="connection-dates"
										/>
									</label>
								</div>
								<p id="connection-dates" class="muted field-hint">{t.dates}</p>
							</div>
							<button class="button primary" type="submit">{t.submit}</button>
						</fieldset>
					</form>
				{:else}
					<p class="muted">{t.errors.provider_not_configured}</p>
				{/if}
			</div>
		</section>
	{/if}

	<section class="panel" aria-labelledby="logo-dev-settings">
		<div class="panel-head">
			<h2 id="logo-dev-settings" class="research-section-title">{t.logoTitle}</h2>
			<span class="muted">{logoConfig.configured ? t.logoConfigured : t.logoUnconfigured}</span>
		</div>
		<div class="panel-body">
			<p class="muted">{t.logoDescription}</p>
			{#if !data.passkeyEnabled}
				<p class="muted field-hint">{t.setupInstructions}</p>
			{:else if !data.signedIn}
				<a class="button primary" href={resolve('/login')}>{passkeys.signIn}</a>
			{:else if !data.vaultReady}
				<p class="muted field-hint">{t.vaultInstructions}</p>
			{:else if !fresh}
				<p class="muted field-hint">{t.verifyHelp}</p>
				<button class="button verify" type="button" disabled={!available} onclick={verify}>
					{passkeys.refresh}
				</button>
			{:else}
				<form method="post" autocomplete="off" onsubmit={saveLogoKey}>
					<fieldset disabled={!ready || logoPending}>
						<label>
							{t.logoKey}
							<input
								aria-label={t.logoKey}
								type="text"
								bind:value={logoApiKey}
								maxlength="512"
								autocomplete="off"
								autocapitalize="none"
								autocorrect="off"
								spellcheck="false"
							/>
						</label>
						<p class="muted field-hint">{t.logoKeyHelp}</p>
						<div class="credential-actions">
							<button
								class="button primary"
								type="submit"
								aria-label={logoConfig.configured ? t.logoReplace : t.logoSave}
								>{logoConfig.configured ? t.logoReplace : t.logoSave}</button
							>
							{#if logoConfig.configured}
								<button
									class="button"
									type="button"
									aria-label={t.logoRemove}
									onclick={removeLogoKey}>{t.logoRemove}</button
								>
							{/if}
						</div>
					</fieldset>
				</form>
			{/if}
			{#if logoPending || logoStatus}
				<p class="connection-status muted" role="status">
					{logoPending ? t.logoSaving : logoStatus}
				</p>
			{/if}
			{#if logoError}<p class="connection-status connection-error" role="alert">{logoError}</p>{/if}
		</div>
	</section>

	<p class="connection-status muted" role="status">{pending ? progress[pending] : status}</p>
	<p class="connection-status connection-error" role="alert">{errorMessage}</p>

	{#if result}
		<section class="panel" aria-labelledby="connection-result">
			<div class="panel-head">
				<h2 id="connection-result" class="research-section-title">{t.result}</h2>
			</div>
			<div class="panel-body">
				<dl class="result-grid">
					<div>
						<dt>{t.instrument}</dt>
						<dd>{providerNames[result.provider]} · {result.symbol}</dd>
					</div>
					<div>
						<dt>{t.currency}</dt>
						<dd>{result.currency}</dd>
					</div>
					<div>
						<dt>{t.requests}</dt>
						<dd>{result.requests}</dd>
					</div>
					<div>
						<dt>{t.bars}</dt>
						<dd>{result.bars}</dd>
					</div>
					<div>
						<dt>{t.rawVolumeBars}</dt>
						<dd>{result.rawVolumeBars}</dd>
					</div>
					{#if result.firstSession && result.lastSession}
						<div>
							<dt>{t.sessions}</dt>
							<dd>
								<time datetime={result.firstSession}>{result.firstSession}</time>
								{#if result.lastSession !== result.firstSession}
									– <time datetime={result.lastSession}>{result.lastSession}</time>
								{/if}
							</dd>
						</div>
					{/if}
					{#if result.lastObservedAt}
						<div>
							<dt>{t.observedAt}</dt>
							<dd>
								<time datetime={result.lastObservedAt}
									>{dateTime.format(new Date(result.lastObservedAt))}</time
								>
							</dd>
						</div>
					{/if}
				</dl>
				{#if !result.bars}
					<p class="muted field-hint">{t.noBars}</p>
				{/if}
			</div>
		</section>
	{/if}
</div>

<style>
	.connection-page {
		display: grid;
		gap: 16px;
		max-width: 680px;
	}
	.page-heading {
		margin-block-end: 4px;
	}
	fieldset {
		display: grid;
		align-items: start;
		gap: 14px;
		min-width: 0;
		padding: 0;
		margin: 0;
		border: 0;
	}
	.field-grid,
	.result-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 12px 16px;
	}
	label {
		display: grid;
		gap: 6px;
		min-width: 0;
		font-weight: 650;
	}
	input,
	select {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 0 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
		font-weight: 400;
	}
	.button {
		justify-self: start;
	}
	.field-hint,
	.availability p {
		margin-block-start: 6px;
	}
	.connection-status:empty {
		position: absolute;
	}
	.provider-selection {
		max-width: 320px;
	}
	.credential-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.verify {
		margin-block-start: 12px;
	}
	.connection-error {
		color: var(--negative);
	}
	.result-grid,
	dd {
		margin: 0;
	}
	dd {
		overflow-wrap: anywhere;
		font-weight: 650;
	}
	dt {
		color: var(--muted);
	}
	@media (max-width: 500px) {
		.field-grid,
		.result-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
