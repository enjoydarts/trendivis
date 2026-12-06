<script lang="ts">
	import { onMount } from 'svelte';
	import type { previewMarketHistory } from '@trendivis/providers';
	import type { PageProps } from './$types';

	type Summary = Awaited<ReturnType<typeof previewMarketHistory>>;
	type Provider = Summary['provider'];

	const providerNames = { jquants: 'J-Quants', eodhd: 'EODHD' } as const;
	const sampleSymbols = { jquants: '7203', eodhd: 'AAPL.US' } as const;
	const enErrors = {
		invalid_request: 'Enter one valid symbol, an API key, and a date range of up to 31 days.',
		provider_invalid_request: 'The provider could not use this symbol or date range.',
		provider_authentication: 'The provider rejected access. Check your API key and plan.',
		provider_invalid_response: 'The provider returned unusable data. Check the symbol and dates.',
		provider_http_error: 'The provider returned an error. Check your plan and available dates.',
		provider_transport_error: 'The provider could not be reached. Try again later.',
		provider_rate_limited: 'The provider rate limit was reached. Try again later.',
		provider_budget_exhausted: 'The check used up its request limit. Try a shorter date range.',
		market_connection_unavailable: 'Connection checks require a local installation.',
		authentication_required: 'Sign in with your local passkey and try again.',
		invalid_origin: 'Open Trendivis at its configured local URL and try again.'
	};
	const jaErrors: typeof enErrors = {
		invalid_request: '有効な銘柄コードを1件、APIキー、31日以内の日付範囲を入力してください。',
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
		market_connection_unavailable: '接続確認はローカル環境で利用できます。',
		authentication_required: 'ローカルのパスキーでサインインして再試行してください。',
		invalid_origin: '設定済みのローカルURLで Trendivis を開き直してください。'
	};
	const copy = {
		en: {
			title: 'Market data connection',
			description: 'Check access to daily prices for one symbol on your local installation.',
			setup: 'Enable local passkey sign-in',
			setupInstructions:
				'Follow the “Owner sign-in with passkeys” section in the project README. Open Trendivis at the configured localhost URL and sign in.',
			localOnly: 'Connection checks are available on localhost.',
			javascript: 'Enable JavaScript to run a connection check.',
			provider: 'Data provider',
			symbol: 'Symbol',
			start: 'Start date',
			end: 'End date (optional)',
			dates:
				'Leave the end date blank to check one day. Choose up to 31 calendar days within your plan’s data coverage.',
			key: 'API key',
			keyHelp: 'Trendivis uses this key for this check and clears the field afterward.',
			submit: 'Check connection',
			checking: 'Checking connection…',
			complete: 'Connection check complete.',
			failure: 'The connection check failed. Try again.',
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
			description: 'ローカル環境で、1銘柄の日足データを取得できるか確認します。',
			setup: 'ローカルでパスキーを有効にする',
			setupInstructions:
				'プロジェクトの README にある「Owner sign-in with passkeys」の手順に沿って設定し、設定済みの localhost URL で Trendivis を開いてサインインしてください。',
			localOnly: '接続確認は localhost で利用できます。',
			javascript: '接続確認には JavaScript を有効にしてください。',
			provider: 'データプロバイダー',
			symbol: '銘柄コード',
			start: '開始日',
			end: '終了日（任意）',
			dates:
				'1日分を確認するには終了日を空欄にします。契約プランで取得可能な期間内で、最長31日間を指定できます。',
			key: 'APIキー',
			keyHelp: 'APIキーはこの接続確認に使用し、処理後に入力欄を消去します。',
			submit: '接続を確認',
			checking: '接続を確認しています…',
			complete: '接続確認が完了しました。',
			failure: '接続を確認できませんでした。再試行してください。',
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
	let t = $derived(copy[data.locale]);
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
	let ready = $state(false);
	let pending = $state(false);
	let errorCode = $state('');
	let result = $state.raw<Summary | null>(null);
	let errorMessage = $derived.by(() => {
		if (!errorCode) return '';
		if (Object.hasOwn(t.errors, errorCode)) return t.errors[errorCode as keyof typeof enErrors];
		return t.failure;
	});
	let blocked = $derived(
		errorCode === 'authentication_required' || errorCode === 'market_connection_unavailable'
	);

	onMount(() => {
		ready = true;
	});

	async function check(event: SubmitEvent) {
		event.preventDefault();
		if (!ready || pending || blocked || !data.canCheck) return;

		errorCode = '';
		result = null;
		const end = to || from;
		const day = 86_400_000;
		if (
			!symbol.trim() ||
			!apiKey.trim() ||
			end < from ||
			Date.parse(end) - Date.parse(from) > 30 * day
		) {
			errorCode = 'invalid_request';
			return;
		}

		pending = true;
		try {
			const response = await fetch('/api/v1/market-connection', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				cache: 'no-store',
				body: JSON.stringify({ provider, symbol: symbol.trim(), from, to: end, apiKey })
			});
			if (response.ok) {
				result = (await response.json()) as Summary;
			} else {
				const failure = (await response.json()) as { error?: { code?: string } };
				errorCode = failure.error?.code || 'unknown';
			}
		} catch {
			errorCode = 'unknown';
		} finally {
			apiKey = '';
			pending = false;
		}
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<div class="connection-page">
	<header class="page-heading">
		<div>
			<h1>{t.title}</h1>
			<p>{t.description}</p>
		</div>
	</header>

	{#if data.canCheck}
		<form class="panel panel-body" method="post" autocomplete="off" onsubmit={check}>
			<fieldset disabled={!ready || pending || blocked}>
				<div class="field-grid">
					<label>
						{t.provider}
						<select bind:value={provider}>
							<option value="jquants">J-Quants</option>
							<option value="eodhd">EODHD</option>
						</select>
					</label>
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
				</div>
				<div>
					<div class="field-grid">
						<label>
							{t.start}
							<input type="date" bind:value={from} aria-describedby="connection-dates" required />
						</label>
						<label>
							{t.end}
							<input type="date" bind:value={to} min={from} aria-describedby="connection-dates" />
						</label>
					</div>
					<p id="connection-dates" class="muted field-hint">{t.dates}</p>
				</div>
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
				<button class="button primary" type="submit">{t.submit}</button>
			</fieldset>

			<noscript><p class="field-hint">{t.javascript}</p></noscript>
			<p class="connection-status muted" role="status">
				{pending ? t.checking : result ? t.complete : ''}
			</p>
			<p class="connection-status connection-error" role="alert">{errorMessage}</p>
		</form>
	{:else}
		<section class="panel panel-body availability" aria-labelledby="connection-availability">
			<h2 id="connection-availability">{data.passkeyEnabled ? t.localOnly : t.setup}</h2>
			{#if !data.passkeyEnabled}
				<p class="muted">{t.setupInstructions}</p>
			{/if}
		</section>
	{/if}

	{#if result}
		<section class="panel" aria-labelledby="connection-result">
			<div class="panel-head"><h2 id="connection-result">{t.result}</h2></div>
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
	.connection-status:not(:empty) {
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
