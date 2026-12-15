<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import { tick } from 'svelte';
	import { passkeyErrorMessage, signInWithPasskey } from '$lib/passkey-ui';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { PageProps } from './$types';
	let { data, form }: PageProps = $props();
	let verifiedForMutation = $state(false);
	let authenticating = $state(false);
	let verificationMessage = $state<string | null>(null);
	let verifyingBudget = $state(false);
	const passkeyRetryAttempted = new WeakSet<HTMLFormElement>();
	let taskModels = $state<Record<string, string>>({});
	let taskModelNames = $state<Record<string, string>>({});
	let taskOutputLimits = $state<Record<string, string>>({});
	let taskEnabled = $state<Record<string, boolean>>({});
	function initialBudgetValues() {
		const budget = data.settings.budget;
		return {
			dailyUsd: budget ? usd(budget.dailyPico) : '',
			monthlyUsd: budget ? usd(budget.monthlyPico) : '',
			perRunUsd: budget ? usd(budget.perRunPico) : '',
			dailyCalls: String(budget?.dailyCalls ?? ''),
			concurrentCalls: String(budget?.concurrentCalls ?? '')
		};
	}
	let budgetValues = $state(initialBudgetValues());
	let modelPickerOpen = $state(false);
	let activeModelTask = $state<string | null>(null);
	let modelQuery = $state('');
	let modelResults = $state<Array<{ id: string; displayName: string }>>([]);
	let modelNextOffset = $state<number | null>(null);
	let modelTotal = $state(0);
	let modelLoading = $state(false);
	let modelError = $state<string | null>(null);
	let modelSearchElement = $state<HTMLInputElement>();
	let modelDialogElement = $state<HTMLDialogElement>();
	let restorePickerFocus: HTMLElement | null = null;
	let modelSearchTimer: ReturnType<typeof setTimeout> | undefined;
	let modelRequestGeneration = 0;
	const providerNames = {
		openai: 'OpenAI',
		anthropic: 'Anthropic',
		openrouter: 'OpenRouter'
	} as const;
	const taskNames = {
		market: '市場',
		index: '指数',
		sector: 'セクター',
		instrument: '銘柄',
		comparison: '銘柄比較',
		historical: '過去時点',
		verification: '検証'
	} as const;
	const errors: Record<string, string> = {
		fresh_passkey_required: '設定を変更するには、パスキーで再認証してください。',
		key_missing: 'OpenRouter APIキーを登録してください。',
		invalid_key: 'OpenRouter APIキーの形式を確認してください。',
		key_storage_unavailable:
			'APIキーを安全に保存できません。Cloudflare Secrets Storeの設定を確認してください。',
		sync_failed: 'モデル一覧を取得できませんでした。前回の一覧は保持されています。',
		invalid_provider: 'プロバイダーを確認してください。',
		invalid_task_settings: 'タスク設定を確認してください。',
		model_not_enabled: '有効なプロバイダーの同期済みモデルを選択してください。',
		model_price_unavailable: 'このモデルの予算チェックに使える料金を確認できませんでした。',
		invalid_budget: '正の上限と回数を入力してください。',
		storage_unavailable: 'AI設定を保存できませんでした。',
		budget_save_failed: '予算を保存できませんでした。',
		invalid_data_sharing: '送信設定を読み込み直してから、もう一度お試しください。',
		data_sharing_save_failed: '外部送信の設定を保存できませんでした。'
	};
	function usd(value: number) {
		const digits = String(value).padStart(13, '0');
		return `${digits.slice(0, -12)}.${digits.slice(-12)}`.replace(/0+$/, '').replace(/\.$/, '');
	}
	function modelForTask(task: (typeof data.settings.tasks)[number]) {
		return taskModels[task.task] ?? (task.provider === 'openrouter' ? (task.model ?? '') : '');
	}
	function modelNameForTask(task: (typeof data.settings.tasks)[number]) {
		const id = modelForTask(task);
		if (!id) return 'モデルを選択';
		return taskModelNames[task.task] ?? (id === task.model ? (task.modelDisplayName ?? id) : id);
	}
	async function fetchModels(reset: boolean, expectedGeneration?: number) {
		const generation = reset
			? ++modelRequestGeneration
			: (expectedGeneration ?? modelRequestGeneration);
		const offset = reset ? 0 : modelNextOffset;
		if (offset === null && !reset) return;
		if (reset) {
			modelResults = [];
			modelTotal = 0;
			modelNextOffset = null;
		}
		modelLoading = true;
		modelError = null;
		try {
			const params = new URLSearchParams({
				q: modelQuery.trim(),
				limit: '40',
				offset: String(offset ?? 0)
			});
			const response = await fetch(`/api/v1/insights/ai-models?${params}`, {
				headers: { accept: 'application/json' }
			});
			if (!response.ok) throw new Error('model_search_failed');
			const payload: unknown = await response.json();
			if (!payload || typeof payload !== 'object') throw new Error('invalid_model_response');
			const result = payload as { items?: unknown; nextOffset?: unknown; total?: unknown };
			if (
				!Array.isArray(result.items) ||
				typeof result.total !== 'number' ||
				!(result.nextOffset === null || typeof result.nextOffset === 'number')
			)
				throw new Error('invalid_model_response');
			const items = result.items.filter(
				(item): item is { id: string; displayName: string } =>
					!!item &&
					typeof item === 'object' &&
					'id' in item &&
					typeof item.id === 'string' &&
					'displayName' in item &&
					typeof item.displayName === 'string'
			);
			if (generation !== modelRequestGeneration) return;
			modelResults = reset
				? items
				: [
						...modelResults,
						...items.filter((item) => !modelResults.some((existing) => existing.id === item.id))
					];
			modelNextOffset = result.nextOffset;
			modelTotal = result.total;
		} catch {
			if (generation === modelRequestGeneration)
				modelError = 'モデル一覧を読み込めませんでした。検索語を変えるか、もう一度お試しください。';
		} finally {
			if (generation === modelRequestGeneration) modelLoading = false;
		}
	}
	async function openModelPicker(taskId: string, trigger: HTMLElement) {
		activeModelTask = taskId;
		restorePickerFocus = trigger;
		modelQuery = '';
		modelResults = [];
		modelNextOffset = null;
		modelTotal = 0;
		modelError = null;
		modelPickerOpen = true;
		await tick();
		if (modelDialogElement && !modelDialogElement.open) modelDialogElement.showModal();
		modelSearchElement?.focus();
		void fetchModels(true);
	}
	function closeModelPicker() {
		modelRequestGeneration++;
		modelPickerOpen = false;
		if (modelDialogElement?.open) modelDialogElement.close();
		activeModelTask = null;
		if (modelSearchTimer) clearTimeout(modelSearchTimer);
		const trigger = restorePickerFocus;
		void tick().then(() => trigger?.focus());
	}
	function handleModelDialogCancel(event: Event) {
		event.preventDefault();
		closeModelPicker();
	}
	function onModelQueryInput() {
		if (modelSearchTimer) clearTimeout(modelSearchTimer);
		modelRequestGeneration++;
		modelResults = [];
		modelNextOffset = null;
		modelTotal = 0;
		modelLoading = true;
		modelError = null;
		modelSearchTimer = setTimeout(() => void fetchModels(true), 250);
	}
	function chooseModel(model: { id: string; displayName: string }) {
		if (activeModelTask) {
			taskModels[activeModelTask] = model.id;
			taskModelNames[activeModelTask] = model.displayName;
		}
		closeModelPicker();
	}
	function rateSummary(value: unknown) {
		if (!value || typeof value !== 'object') return null;
		const rates = value as Record<string, unknown>;
		return {
			input: typeof rates.input === 'string' ? rates.input : '—',
			output: typeof rates.output === 'string' ? rates.output : '—',
			cacheRead: typeof rates.cacheRead === 'string' ? rates.cacheRead : null
		};
	}
	function isFreshPasskeyFailure(result: unknown) {
		if (!result || typeof result !== 'object' || !('type' in result) || result.type !== 'failure')
			return false;
		const payload = 'data' in result ? result.data : null;
		return (
			!!payload &&
			typeof payload === 'object' &&
			'error' in payload &&
			payload.error === 'fresh_passkey_required'
		);
	}
	const requestPasskey: SubmitFunction = ({ action, formElement, submitter, cancel }) => {
		const verifyAndRetry = async () => {
			if (authenticating) {
				passkeyRetryAttempted.delete(formElement);
				return;
			}
			authenticating = true;
			verifyingBudget = action.searchParams.has('/budget');
			verificationMessage = null;
			try {
				await signInWithPasskey();
				verifiedForMutation = true;
				const button =
					submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement
						? submitter
						: undefined;
				formElement.requestSubmit(button);
			} catch (cause) {
				passkeyRetryAttempted.delete(formElement);
				verificationMessage = passkeyErrorMessage(cause, data.locale);
			} finally {
				authenticating = false;
			}
		};
		if (!data.fresh && !verifiedForMutation && !passkeyRetryAttempted.has(formElement)) {
			passkeyRetryAttempted.add(formElement);
			cancel();
			void verifyAndRetry();
			return;
		}
		return async ({ result, update }) => {
			if (isFreshPasskeyFailure(result)) {
				if (passkeyRetryAttempted.has(formElement)) {
					passkeyRetryAttempted.delete(formElement);
					verifiedForMutation = false;
					await update({ reset: false });
					return;
				}
				passkeyRetryAttempted.add(formElement);
				verifiedForMutation = false;
				await verifyAndRetry();
				return;
			}
			passkeyRetryAttempted.delete(formElement);
			if (result.type === 'success' && formElement.action.includes('?/apiKey')) {
				formElement.reset();
			}
			await update({ reset: false });
		};
	};
</script>

<svelte:head><title>AIモデル設定 · Trendivis</title></svelte:head>

<div class="ai-settings-page">
	<header class="page-heading">
		<div>
			<h1>AIモデル設定</h1>
			<p>
				OpenRouter接続、タスクごとのモデル、利用上限を管理します。APIキーは保護された保存先へ登録し、画面には再表示しません。
			</p>
		</div>
		<a class="cost-link" href={resolve('/ai-costs')}>AI利用状況と費用を見る →</a>
	</header>

	{#if form?.error && form.error !== 'invalid_budget' && form.error !== 'budget_save_failed' && form.error !== 'invalid_data_sharing' && form.error !== 'data_sharing_save_failed'}<p
			class="notice negative"
			role="alert"
		>
			{errors[form.error] ?? '設定を保存できませんでした。入力値とモデルの状態を確認してください。'}
		</p>{/if}
	{#if form?.saved === 'task'}<p class="notice" role="status">
			{taskNames[form.task]} の設定を保存しました。
		</p>{/if}
	{#if form?.saved === 'apiKey'}<p class="notice" role="status">
			OpenRouter APIキーを保存しました。{#if form.activated}OpenRouterを有効にしました。{/if}
		</p>{/if}

	{#if !data.fresh}<p class="notice">
			保存時にパスキーで本人確認します。予算が未設定の場合はAI分析を実行しません。
		</p>{/if}
	{#if authenticating && !verifyingBudget}<p class="notice" role="status">
			パスキーで本人確認しています。ブラウザーの案内に従ってください。
		</p>{/if}
	{#if verificationMessage && !verifyingBudget}<p class="notice negative" role="alert">
			{verificationMessage}
		</p>{/if}

	<section class="panel settings-section" aria-labelledby="ai-data-policy">
		<div class="panel-head section-heading">
			<div>
				<h2 id="ai-data-policy">AI分析データの外部送信</h2>
				<p>AI分析に使う株式・指数の指標をOpenRouterへ送るか設定します。</p>
			</div>
		</div>
		{#if form?.saved === 'dataSharing'}<p class="notice" role="status">
				{form.enabled
					? 'OpenRouterへの分析データ送信を許可しました。'
					: 'OpenRouterへの分析データ送信を停止しました。'}
			</p>{/if}
		{#if form?.error === 'invalid_data_sharing' || form?.error === 'data_sharing_save_failed'}<p
				class="notice negative"
				role="alert"
			>
				{errors[form.error]}
			</p>{/if}
		<div class="sharing-control">
			<div class="sharing-state">
				<strong
					>{data.openRouterMarketDataEnabled
						? '送信を許可しています'
						: '送信を停止しています'}</strong
				>
				<p>設定は保存されます。分析のたびの確認は不要で、いつでも停止できます。</p>
			</div>
			<form method="POST" action="?/dataSharing" use:enhance={requestPasskey}>
				<input
					type="hidden"
					name="enabled"
					value={data.openRouterMarketDataEnabled ? 'false' : 'true'}
				/>
				<button class="button" class:primary={!data.openRouterMarketDataEnabled} type="submit">
					{data.openRouterMarketDataEnabled
						? 'OpenRouterへの送信を停止'
						: 'OpenRouterへの送信を許可'}
				</button>
			</form>
		</div>
	</section>

	<section class="panel settings-section" aria-labelledby="providers-heading">
		<div class="panel-head">
			<div>
				<h2 id="providers-heading">OpenRouter接続</h2>
				<p class="muted">
					AI分析はOpenRouter経由で実行します。モデル一覧の同期は読み取り専用で、推論リクエストは送信しません。
				</p>
			</div>
		</div>
		<div class="provider-grid">
			{#each data.settings.providers.filter((item) => item.provider === 'openrouter') as provider (provider.provider)}
				<article class="provider-card">
					<div class="provider-title">
						<h3>{providerNames[provider.provider]}</h3>
						<span class:enabled={provider.enabled && provider.configured} class="state-pill"
							>{provider.enabled && provider.configured ? '接続有効' : '未接続'}</span
						>
					</div>
					<dl class="provider-status">
						<div>
							<dt>APIキー</dt>
							<dd>{provider.configured ? '設定済み' : '未設定'}</dd>
						</div>
						<div>
							<dt>モデル一覧</dt>
							<dd>{provider.syncedAt ? `同期済み · ${provider.syncedAt}` : '未同期'}</dd>
						</div>
					</dl>
					<form
						id="openrouter-api-key"
						method="POST"
						action="?/apiKey"
						class="api-key-form"
						use:enhance={requestPasskey}
					>
						<label
							>OpenRouter APIキー（登録または置換）
							<input
								type="password"
								name="apiKey"
								maxlength="512"
								autocomplete="new-password"
								spellcheck="false"
								required
								disabled={!data.keyStorageReady}
							/>
						</label>
						{#if !data.keyStorageReady}<p class="key-unavailable" role="status">
								APIキー用の暗号化保存先が利用できないため、現在は登録できません。保存先の準備が完了すると、この入力欄から登録できます。
							</p>{/if}
						{#if provider.enabled}
							<button class="button primary" type="submit" disabled={!data.keyStorageReady}
								>APIキーを安全に保存</button
							>
						{:else}
							<button
								class="button primary"
								type="submit"
								name="activate"
								value="true"
								disabled={!data.keyStorageReady}>APIキーを保存して有効にする</button
							>
						{/if}
						<p class="key-help">
							キーは暗号化されたサーバー保存先に保管し、保存後も値を表示しません。再入力すると現在のキーを置き換えます。
						</p>
					</form>
					{#if provider.configured || provider.enabled}
						<form
							method="POST"
							action="?/provider"
							class="inline-form"
							use:enhance={requestPasskey}
						>
							<input type="hidden" name="provider" value={provider.provider} />
							<button
								class="button"
								type="submit"
								name="enabled"
								value={provider.enabled ? 'false' : 'true'}
							>
								{provider.enabled ? 'OpenRouterを無効にする' : 'OpenRouterを有効にする'}
							</button>
						</form>
					{/if}
					<form method="POST" action="?/sync" class="sync-form" use:enhance={requestPasskey}>
						<input type="hidden" name="provider" value={provider.provider} />
						<button class="button primary" type="submit" disabled={!provider.configured}
							>モデル一覧を同期</button
						>
						<span>モデル名と対応情報を読み取ります。推論リクエストは送信しません。</span>
					</form>
				</article>
			{/each}
		</div>
	</section>

	<section class="panel settings-section" aria-labelledby="tasks-heading">
		<div class="panel-head">
			<div>
				<h2 id="tasks-heading">タスク別モデル</h2>
				<p class="muted">
					OpenRouterが自動で選ぶ経路を使い、タスクごとにモデルと出力上限を設定します。テキスト・構造化出力に対応するモデルを公式一覧から検索します。料金はモデル設定の保存時に更新します。
				</p>
			</div>
		</div>
		<div class="task-grid">
			{#each data.settings.tasks as task (task.task)}
				<form class="task-card" method="POST" action="?/task" use:enhance={requestPasskey}>
					<div class="task-title">
						<h3>{taskNames[task.task]}</h3>
						<span>{task.enabled ? '有効' : '停止中'}</span>
					</div>
					<input type="hidden" name="task" value={task.task} />
					<input type="hidden" name="provider" value="openrouter" />
					<input type="hidden" name="model" value={modelForTask(task)} />
					<div class="task-fields">
						<div class="model-field">
							<span>モデル</span>
							<button
								class="model-picker-trigger"
								type="button"
								aria-haspopup="dialog"
								onclick={(event) => void openModelPicker(task.task, event.currentTarget)}
							>
								<strong>{modelNameForTask(task)}</strong>
								<span>{modelForTask(task) || '公式一覧から検索'}</span>
								<span class="model-trigger-action">モデルを選ぶ</span>
							</button>
						</div>
						<label
							>最大出力トークン<input
								type="number"
								name="maxOutputTokens"
								min="1"
								max="8192"
								step="1"
								value={taskOutputLimits[task.task] ?? task.maxOutputTokens}
								oninput={(event) => (taskOutputLimits[task.task] = event.currentTarget.value)}
								required
							/></label
						>
					</div>
					<div class="task-actions">
						<label class="check"
							><input
								type="checkbox"
								name="enabled"
								value="true"
								checked={taskEnabled[task.task] ?? task.enabled}
								onchange={(event) => (taskEnabled[task.task] = event.currentTarget.checked)}
							/>このタスクを有効にする</label
						>
						<button class="button primary" type="submit">設定を保存</button>
					</div>
				</form>
			{/each}
		</div>
	</section>

	{#if modelPickerOpen}
		<dialog
			bind:this={modelDialogElement}
			class="model-dialog"
			aria-modal="true"
			aria-labelledby="model-dialog-title"
			aria-describedby="model-dialog-description"
			oncancel={handleModelDialogCancel}
		>
			<header class="model-dialog-heading">
				<div>
					<h2 id="model-dialog-title">OpenRouterモデルを選択</h2>
					<p id="model-dialog-description">
						公式モデル一覧を検索できます。表示するのはテキストと構造化出力に対応するモデルです。
					</p>
				</div>
				<button class="button" type="button" onclick={closeModelPicker} aria-label="閉じる"
					>閉じる</button
				>
			</header>
			<label class="model-search"
				>モデル名またはIDで検索<input
					bind:this={modelSearchElement}
					type="search"
					bind:value={modelQuery}
					maxlength="200"
					oninput={onModelQueryInput}
					placeholder="例: GPT-5、anthropic/claude"
					autocomplete="off"
				/></label
			>
			<p class="model-count" aria-live="polite">
				{modelTotal.toLocaleString()} 件中 {modelResults.length.toLocaleString()} 件を表示
			</p>
			{#if modelLoading && modelResults.length === 0}<p class="model-state" role="status">
					モデル一覧を読み込んでいます…
				</p>{/if}
			{#if modelError}<div class="model-error" role="alert">
					<p>{modelError}</p>
					<button class="button" type="button" onclick={() => void fetchModels(true)}
						>再読み込み</button
					>
				</div>{/if}
			{#if !modelLoading && !modelError && modelResults.length === 0}<p
					class="model-state"
					role="status"
				>
					該当するモデルがありません。別の語句で検索してください。
				</p>{/if}
			<ul class="model-results" aria-label="検索結果" aria-busy={modelLoading}>
				{#each modelResults as model (model.id)}<li>
						<button
							class="model-result"
							type="button"
							aria-pressed={activeModelTask ? taskModels[activeModelTask] === model.id : false}
							onclick={() => chooseModel(model)}
							><strong>{model.displayName}</strong><span>{model.id}</span></button
						>
					</li>{/each}
			</ul>
			{#if modelNextOffset !== null}<button
					class="button load-more"
					type="button"
					disabled={modelLoading}
					onclick={() => void fetchModels(false, modelRequestGeneration)}
					>{modelLoading ? '読み込み中…' : 'さらに読み込む'}</button
				>{/if}
		</dialog>
	{/if}

	<section class="panel settings-section" aria-labelledby="prices-heading">
		<div class="panel-head">
			<div>
				<h2 id="prices-heading">モデル料金</h2>
				<p class="muted">
					モデル設定の保存時にOpenRouterから料金を取得します。手入力は不要です。OpenRouterが実際の呼出料金を返す場合は、その値も利用状況に表示します。
				</p>
			</div>
		</div>
		{#if data.settings.prices.length}<div class="table-wrap">
				<table>
					<thead
						><tr
							><th>モデル</th><th>最大入力 USD / 1M</th><th>最大出力 USD / 1M</th><th>確認日</th
							></tr
						></thead
					><tbody>
						{#each data.settings.prices as price (price.id)}{@const rates = rateSummary(
								price.rates
							)}<tr
								><td>{price.model}</td><td>{rates?.input ?? '—'}</td><td>{rates?.output ?? '—'}</td
								><td>{price.verified_at}</td></tr
							>{/each}
					</tbody>
				</table>
			</div>{:else}<p class="muted">
				料金はまだありません。モデルを選択して設定を保存すると取得されます。
			</p>{/if}
	</section>

	<section class="panel settings-section" aria-labelledby="budget-heading">
		<div class="panel-head">
			<div>
				<h2 id="budget-heading">予算と実行上限</h2>
				<p class="muted">
					上限はUSDです。金額は0.000000000001
					USD単位、日次呼出は1〜100,000回、同時実行は1〜1,000回です。予算未設定の間はAI分析を実行しません。予算はプロバイダー側の請求上限を保証するものではありません。
				</p>
			</div>
		</div>
		{#if form?.saved === 'budget'}<p class="notice" role="status">予算上限を保存しました。</p>{/if}
		{#if authenticating && verifyingBudget}<p class="notice" role="status">
				パスキーで本人確認しています。ブラウザーの案内に従ってください。
			</p>{/if}
		{#if verificationMessage && verifyingBudget}<p class="notice negative" role="alert">
				{verificationMessage}
			</p>{/if}
		{#if form?.error === 'invalid_budget' || form?.error === 'budget_save_failed'}<p
				class="notice negative"
				role="alert"
			>
				{errors[form.error]}
			</p>{/if}
		<form class="budget-form" method="POST" action="?/budget" use:enhance={requestPasskey}>
			<label
				>日次上限（USD）<input
					type="number"
					name="dailyUsd"
					min="0.000000000001"
					max="9007199.254740991"
					step="0.000000000001"
					value={budgetValues.dailyUsd}
					oninput={(event) => (budgetValues.dailyUsd = event.currentTarget.value)}
					required
				/></label
			>
			<label
				>月次上限（USD）<input
					type="number"
					name="monthlyUsd"
					min="0.000000000001"
					max="9007199.254740991"
					step="0.000000000001"
					value={budgetValues.monthlyUsd}
					oninput={(event) => (budgetValues.monthlyUsd = event.currentTarget.value)}
					required
				/></label
			>
			<label
				>1分析上限（USD）<input
					type="number"
					name="perRunUsd"
					min="0.000000000001"
					max="9007199.254740991"
					step="0.000000000001"
					value={budgetValues.perRunUsd}
					oninput={(event) => (budgetValues.perRunUsd = event.currentTarget.value)}
					required
				/></label
			>
			<label
				>日次API呼出上限<input
					type="number"
					name="dailyCalls"
					min="1"
					max="100000"
					step="1"
					value={budgetValues.dailyCalls}
					oninput={(event) => (budgetValues.dailyCalls = event.currentTarget.value)}
					required
				/></label
			>
			<label
				>同時実行上限<input
					type="number"
					name="concurrentCalls"
					min="1"
					max="1000"
					step="1"
					value={budgetValues.concurrentCalls}
					oninput={(event) => (budgetValues.concurrentCalls = event.currentTarget.value)}
					required
				/></label
			>
			<button class="button primary" type="submit">予算を保存</button>
		</form>
	</section>
</div>

<style>
	.ai-settings-page {
		max-width: 1200px;
		margin-inline: auto;
	}
	.page-heading,
	.panel-head,
	.section-heading {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 20px;
	}
	.page-heading {
		margin-block-end: 22px;
	}
	.page-heading p,
	.panel-head p,
	.section-heading p {
		margin-block-start: 6px;
		max-width: 760px;
		color: var(--muted);
		line-height: 1.55;
	}
	.cost-link {
		flex: none;
	}
	.settings-section {
		margin-block: 18px;
		padding: 0;
		overflow: hidden;
	}
	.settings-section > :not(.panel-head) {
		margin-inline: 19px;
	}
	.settings-section > :last-child {
		margin-block-end: 19px;
	}
	.provider-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 14px;
	}
	.task-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 14px;
	}
	.provider-card,
	.task-card {
		display: grid;
		align-content: start;
		gap: 14px;
		min-width: 0;
		padding: 18px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--surface);
	}
	.provider-card {
		grid-template-columns: minmax(220px, 0.7fr) minmax(0, 1.3fr);
		grid-template-areas:
			'title title'
			'status key'
			'actions key'
			'sync key';
		align-items: start;
	}
	.provider-title {
		grid-area: title;
	}
	.provider-status {
		grid-area: status;
	}
	.api-key-form {
		grid-area: key;
	}
	.inline-form {
		grid-area: actions;
	}
	.sync-form {
		grid-area: sync;
	}
	h2,
	h3,
	p {
		margin-block: 0;
	}
	.panel-head {
		margin-block-end: 18px;
	}
	.settings-section > .panel-head {
		margin-block-end: 0;
	}
	.provider-title,
	.task-title {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
	}
	.state-pill,
	.task-title span {
		padding: 4px 9px;
		border-radius: 999px;
		background: var(--bg);
		color: var(--muted);
		font-size: 0.85rem;
	}
	.state-pill.enabled {
		color: var(--positive, var(--accent));
	}
	.provider-status {
		display: grid;
		gap: 8px;
		margin: 0;
	}
	.provider-status div {
		display: flex;
		justify-content: space-between;
		gap: 10px;
	}
	.provider-status dt,
	.muted,
	.sync-form span {
		color: var(--muted);
	}
	.provider-status dd {
		margin: 0;
		text-align: end;
	}
	.api-key-form {
		display: grid;
		align-content: start;
		gap: 10px;
		min-width: 0;
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--bg);
	}
	.api-key-form input {
		max-width: 560px;
	}
	.key-help {
		margin: 0;
		color: var(--muted);
		font-size: 0.9rem;
		line-height: 1.45;
	}
	.key-unavailable {
		margin: 0;
		padding: 10px 12px;
		border-radius: 8px;
		background: var(--surface);
		color: var(--negative);
		line-height: 1.45;
	}
	.inline-form,
	.sync-form {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
	}
	.sync-form {
		align-items: flex-start;
	}
	.sync-form span {
		flex-basis: 100%;
		font-size: 0.85rem;
		line-height: 1.45;
	}
	.check {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.task-fields {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 12px;
	}
	.task-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		padding-block-start: 4px;
	}
	label {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	input:not([type='checkbox']) {
		width: 100%;
		min-width: 0;
		min-height: 42px;
		padding: 8px 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		color: var(--text);
		background: var(--bg);
		font: inherit;
	}
	input[type='checkbox'] {
		width: 18px;
		height: 18px;
	}
	.button {
		justify-self: start;
		min-height: 40px;
		padding: 8px 13px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--surface);
		color: var(--text);
		font: inherit;
		cursor: pointer;
	}
	.button.primary {
		background: var(--brand);
		color: var(--on-brand);
		border-color: var(--brand);
	}
	.button:disabled {
		background: var(--panel-raised);
		border-color: var(--border);
		color: var(--muted);
		opacity: 1;
		cursor: not-allowed;
	}
	.notice {
		margin-block: 14px;
		padding: 12px 14px;
		border-radius: 8px;
		background: var(--surface);
	}
	.notice.negative {
		color: var(--negative);
	}
	.sharing-control {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 18px;
		margin: 0 19px 19px;
		padding: 16px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--surface);
	}
	.sharing-state {
		display: grid;
		gap: 5px;
		min-width: 0;
	}
	.sharing-state p {
		margin: 0;
		color: var(--muted);
		line-height: 1.5;
	}
	.budget-form {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: end;
		gap: 14px;
	}
	.budget-form button {
		min-width: 160px;
		grid-column: 1 / -1;
		justify-self: end;
	}
	.model-field {
		display: grid;
		align-content: start;
		gap: 6px;
		min-width: 0;
	}
	.model-picker-trigger {
		display: grid;
		gap: 4px;
		width: 100%;
		min-width: 0;
		min-height: 72px;
		grid-template-columns: minmax(0, 1fr);
		padding: 9px 11px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.model-picker-trigger:hover,
	.model-picker-trigger:focus-visible {
		border-color: var(--brand);
		outline: 2px solid color-mix(in srgb, var(--brand) 22%, transparent);
		outline-offset: 1px;
	}
	.model-picker-trigger strong,
	.model-picker-trigger > span {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.model-picker-trigger > span {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.model-picker-trigger .model-trigger-action {
		color: var(--brand);
		font-weight: 600;
	}
	.model-dialog {
		position: fixed;
		inset: 50% auto auto 50%;
		transform: translate(-50%, -50%);
		margin: 0;
		display: grid;
		grid-template-rows: auto auto auto minmax(0, 1fr) auto;
		gap: 14px;
		width: min(760px, calc(100vw - 32px));
		max-height: calc(100dvh - 32px);
		padding: clamp(16px, 3vw, 24px);
		border: 1px solid var(--border);
		border-radius: 14px;
		background: var(--surface);
		color: var(--text);
		box-shadow: 0 20px 70px rgb(0 0 0 / 28%);
		outline: none;
	}
	.model-dialog::backdrop {
		background: rgb(0 0 0 / 58%);
	}
	.model-dialog-heading {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 14px;
	}
	.model-dialog-heading h2 {
		margin: 0;
	}
	.model-dialog-heading p {
		margin-block-start: 5px;
		color: var(--muted);
		line-height: 1.45;
	}
	.model-search {
		display: grid;
		gap: 6px;
	}
	.model-count {
		color: var(--muted);
		font-size: 0.9rem;
	}
	.model-results {
		display: grid;
		align-content: start;
		gap: 8px;
		min-height: 0;
		max-height: 48dvh;
		overflow: auto;
		margin: 0;
		padding: 0 4px 0 0;
		list-style: none;
	}
	.model-result {
		display: grid;
		gap: 4px;
		width: 100%;
		padding: 11px 12px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		text-align: start;
		cursor: pointer;
	}
	.model-result:hover,
	.model-result[aria-pressed='true'] {
		border-color: var(--brand);
		background: var(--panel-raised);
	}
	.model-result span {
		color: var(--muted);
		font-size: 0.88rem;
		overflow-wrap: anywhere;
	}
	.model-state,
	.model-error {
		padding: 14px;
		color: var(--muted);
	}
	.model-error {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		color: var(--negative);
	}
	.load-more {
		justify-self: center;
	}
	.table-wrap {
		overflow: auto;
		margin-block-start: 18px;
	}
	table {
		width: 100%;
		border-collapse: collapse;
	}
	th,
	td {
		text-align: start;
		padding: 10px;
		border-bottom: 1px solid var(--border);
		white-space: nowrap;
	}
	@media (max-width: 900px) {
		.budget-form {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 640px) {
		.page-heading,
		.panel-head,
		.section-heading {
			flex-direction: column;
		}
		.provider-grid,
		.task-grid,
		.task-fields,
		.budget-form {
			grid-template-columns: 1fr;
		}
		.provider-card {
			grid-template-columns: minmax(0, 1fr);
			grid-template-areas: 'title' 'status' 'key' 'actions' 'sync';
		}
		.sharing-control {
			align-items: flex-start;
			flex-direction: column;
		}
		.cost-link {
			align-self: flex-start;
		}
		.model-dialog {
			width: calc(100vw - 32px);
			border-radius: 14px;
		}
		.model-results {
			max-height: 45dvh;
		}
		.model-error {
			align-items: flex-start;
			flex-direction: column;
		}
	}
</style>
