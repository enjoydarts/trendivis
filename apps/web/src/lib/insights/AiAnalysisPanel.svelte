<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { indicatorLabelForKey, type IndicatorKey } from '$lib/insights/IndicatorChart.svelte';
	import { companyLearningQuery, educationKeys } from './learning-explanations.ts';
	import { aiAnalysisErrorMessage } from './ai-analysis-errors.ts';
	import MarketAnalysisEvidence from './MarketAnalysisEvidence.svelte';
	import { formatMarketAnalysisEvidence } from './market-analysis-evidence.ts';

	const guideSource = $derived(
		page.route.id === '/companies/[id]'
			? companyLearningQuery(
					page.params.id,
					page.url.searchParams.get('market'),
					page.url.searchParams
				)
			: ''
	);

	type Market = 'JP' | 'US';
	type Kind = 'market' | 'index' | 'sector' | 'instrument' | 'comparison' | 'historical';
	type Analysis = {
		id: string;
		status: string;
		error?: { code?: string; message?: string } | string | null;
		createdAt?: string;
		publishedAt?: string | null;
		context?: {
			kind?: string;
			market?: Market;
			subjects?: string[];
			session_date?: string;
			as_of?: string;
			evidence?: Record<string, unknown>;
		};
		chart?: unknown;
		result?: Record<string, unknown> | null;
		calls?: unknown[];
	};
	let {
		kind,
		market,
		subjects,
		asOf,
		title = 'AIによるマーケット分析',
		description = '保存済みの価格データから、値動きと指標の根拠を確認できます。',
		subjectLabels = {},
		onSelectIndicator,
		runDetailPath
	}: {
		kind: Kind;
		market: Market;
		subjects: string[];
		asOf?: string;
		title?: string;
		description?: string;
		subjectLabels?: Record<string, string>;
		onSelectIndicator?: (key: IndicatorKey) => void;
		runDetailPath?: (id: string) => `/companies/${string}`;
	} = $props();
	const headingId = $props.id();
	let analysisId = $state<string | null>(null);
	let analysis = $state<Analysis | null>(null);
	let busy = $state(false);
	let errorMessage = $state<string | null>(null);
	let statusMessage = $state<string | null>(null);
	let disposed = false;
	let controller: AbortController | null = null;
	const analysisUrl = resolve('/api/v1/insights/analyses');
	const completed = $derived(analysis?.status === 'succeeded' && !!analysis.result);
	const invalidRequest = $derived(
		(subjects.length === 0 && kind !== 'market' && kind !== 'index') ||
			(kind === 'historical' && !asOf)
	);
	const observations = $derived(
		Array.isArray(analysis?.result?.observations)
			? (analysis.result.observations as Record<string, unknown>[])
			: []
	);
	const conflicts = $derived(
		Array.isArray(analysis?.result?.conflicting_signals)
			? (analysis.result.conflicting_signals as Record<string, unknown>[])
			: []
	);
	const watchpoints = $derived(
		Array.isArray(analysis?.result?.watchpoints)
			? (analysis.result.watchpoints as Record<string, unknown>[])
			: []
	);
	const limitations = $derived(
		Array.isArray(analysis?.result?.limitations)
			? analysis.result.limitations.filter((item): item is string => typeof item === 'string')
			: []
	);
	const trend = $derived(objectValue(analysis?.result?.trend));
	const aggregate = $derived(kind === 'market' || kind === 'sector');
	const statusSections = [
		'short_term',
		'medium_term',
		'long_term',
		'momentum',
		'trend_strength',
		'overheating',
		'volatility',
		'volume_activity',
		'relative_strength'
	] as const;
	const knownStatuses = $derived(
		statusSections.flatMap((key) => {
			const item =
				key === 'short_term' || key === 'medium_term' || key === 'long_term'
					? objectValue(trend[key])
					: objectValue(analysis?.result?.[key]);
			return item.status && item.status !== 'unknown' && item.status !== 'not_applicable'
				? [
						{
							key,
							status: item.status,
							meaning: textValue(item.interpretation),
							evidence: item.evidence_keys
						}
					]
				: [];
		})
	);
	const headlineText = $derived(textValue(objectValue(analysis?.result?.headline).text));
	const summaryText = $derived(textValue(objectValue(analysis?.result?.summary).text));

	function objectValue(value: unknown): Record<string, unknown> {
		return value !== null && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	}
	function textValue(value: unknown) {
		return typeof value === 'string' ? value : '';
	}
	function displayStatus(status: string) {
		return (
			(
				{
					queued: '分析待ち',
					running: '分析中',
					succeeded: '分析完了',
					failed: '分析できませんでした',
					blocked: '分析は利用できません',
					canceled: '分析を停止しました',
					cancelled: '分析を停止しました'
				} as Record<string, string>
			)[status] ?? '状態を確認中'
		);
	}
	function idempotencyKey() {
		return typeof crypto.randomUUID === 'function'
			? crypto.randomUUID()
			: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
	}
	async function getAnalysis(id: string, signal: AbortSignal) {
		const response = await fetch(`${analysisUrl}/${encodeURIComponent(id)}`, {
			credentials: 'same-origin',
			signal
		});
		const body = (await response.json().catch(() => null)) as Analysis | null;
		if (!response.ok || !body)
			throw new Error(aiAnalysisErrorMessage(body?.error) || '分析状況を読み込めませんでした。');
		return body;
	}
	$effect(() => {
		const query = new URLSearchParams({
			kind,
			market,
			subject: subjects.join(','),
			status: 'succeeded'
		});
		untrack(() => {
			controller?.abort();
			controller = null;
			analysis = null;
			analysisId = null;
			busy = false;
			errorMessage = null;
			statusMessage = null;
		});
		if (kind === 'historical' || invalidRequest) return;
		const saved = new AbortController();
		void (async () => {
			try {
				const response = await fetch(`${analysisUrl}?${query}`, { signal: saved.signal });
				if (!response.ok) return;
				const result = (await response.json()) as { items?: { id: string }[] };
				const id = result.items?.[0]?.id;
				if (!id) return;
				const detail = await getAnalysis(id, saved.signal);
				if (saved.signal.aborted || busy || analysisId) return;
				analysis = detail;
				analysisId = id;
			} catch {
				// Optional enhancement. The stored market view and manual controls stay available.
			}
		})();
		return () => saved.abort();
	});
	const pause = (ms: number) =>
		new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

	async function refresh(id = analysisId, allowBusy = false) {
		if (!id || (busy && !allowBusy)) return;
		busy = true;
		errorMessage = null;
		const active = new AbortController();
		controller = active;
		try {
			analysis = await getAnalysis(id, active.signal);
			for (
				let attempt = 0;
				attempt < 20 && !disposed && ['queued', 'running'].includes(analysis.status);
				attempt++
			) {
				await pause(1500);
				if (disposed || active.signal.aborted) return;
				analysis = await getAnalysis(id, active.signal);
			}
			statusMessage = ['queued', 'running'].includes(analysis.status)
				? '分析に時間がかかっています。あとで状態を確認できます。'
				: displayStatus(analysis.status);
			if (['failed', 'blocked', 'canceled', 'cancelled'].includes(analysis.status))
				errorMessage =
					aiAnalysisErrorMessage(analysis.error) ||
					(analysis.status === 'blocked'
						? '外部送信の許可、接続設定、予算などを確認してください。'
						: '時間をおいて再度お試しください。');
		} catch (error) {
			if (!disposed && !active.signal.aborted)
				errorMessage = error instanceof Error ? error.message : '分析状況を取得できませんでした。';
		} finally {
			if (controller === active) {
				busy = false;
				controller = null;
			}
		}
	}
	async function runAnalysis() {
		if (busy) return;
		busy = true;
		errorMessage = null;
		statusMessage = null;
		analysis = null;
		analysisId = null;
		const active = new AbortController();
		controller = active;
		try {
			const response = await fetch(analysisUrl, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json', 'Idempotency-Key': idempotencyKey() },
				body: JSON.stringify({ kind, market, subjects, ...(asOf ? { asOf } : {}) }),
				signal: active.signal
			});
			const body = (await response.json().catch(() => null)) as {
				id?: string;
				status?: string;
				cached?: boolean;
				message?: string;
				error?: string | { code?: string; message?: string };
			} | null;
			if (active.signal.aborted) return;
			if (!response.ok || !body?.id) {
				const code = typeof body?.error === 'string' ? body.error : (body?.error?.code ?? '');
				errorMessage =
					body?.message ??
					(typeof body?.error === 'object' ? body.error?.message : undefined) ??
					(code === 'data_policy'
						? 'このデータの外部送信は許可されていません。'
						: code === 'analysis_not_configured'
							? 'AI接続とタスク設定が必要です。設定画面を確認してください。'
							: '分析を開始できませんでした。');
				statusMessage = '閲覧用の価格チャートはそのまま利用できます。';
				return;
			}
			analysisId = body.id;
			statusMessage = body.cached
				? '保存済みの分析を読み込んでいます。'
				: displayStatus(body.status ?? 'queued');
			await refresh(body.id, true);
		} catch (error) {
			if (!disposed && !active.signal.aborted)
				errorMessage = error instanceof Error ? error.message : '分析を開始できませんでした。';
		} finally {
			if (controller === active) {
				busy = false;
				controller = null;
			}
		}
	}

	const indicatorKeys = new Set<IndicatorKey>([
		'sma20',
		'sma50',
		'sma200',
		'rsi14',
		'macd',
		'macdSignal',
		'macdHistogram'
	]);
	function chartKey(key: string): IndicatorKey | null {
		const evidence = objectValue(analysis?.context?.evidence?.[key]);
		const candidate = typeof evidence.chart_key === 'string' ? evidence.chart_key : key;
		return indicatorKeys.has(candidate as IndicatorKey) ? (candidate as IndicatorKey) : null;
	}
	const comparisonMetricLabels: Readonly<Record<string, string>> = {
		close: '終値',
		return_20: '20取引日の騰落率',
		common_return: '共通期間の騰落率',
		sma20DeviationPct: '20日移動平均との差',
		sma50DeviationPct: '50日移動平均との差',
		sma200DeviationPct: '200日移動平均との差',
		roc5Pct: '5取引日の騰落率',
		roc20Pct: '20取引日の騰落率',
		rsi14: 'RSI（14日）',
		macdHistogram: 'MACDヒストグラム',
		adx14: 'ADX（14日）',
		rvol20: '過去20日平均に対する出来高',
		volatility20dPct: '値動きの大きさ（20日・年率）'
	};
	function comparisonEvidence(key: string) {
		const match = kind === 'comparison' ? /^subject_([1-4])_(.+)$/.exec(key) : null;
		if (!match) return null;
		const id = (analysis?.context?.subjects ?? subjects)[Number(match[1]) - 1];
		return {
			subject: (id && subjectLabels[id]) || `対象銘柄 ${match[1]}`,
			metric: match[2]!
		};
	}
	function comparisonNames(keys: unknown) {
		return [
			...new Set(evidenceKeys(keys).flatMap((key) => comparisonEvidence(key)?.subject ?? []))
		].join('・');
	}
	function evidenceLabel(key: string) {
		const datum = objectValue(analysis?.context?.evidence?.[key]);
		const marketMetric = formatMarketAnalysisEvidence(key, datum);
		if (marketMetric) return `${marketMetric.label} ${marketMetric.amount}`;
		const indicator = chartKey(key);
		const comparison = comparisonEvidence(key);
		const name = comparison
			? `${comparison.subject} · ${comparisonMetricLabels[comparison.metric] ?? comparison.metric}`
			: indicator
				? indicatorLabelForKey(indicator)
				: ({ close: '終値', return_20: '20取引日の騰落率', breadth: '市場の騰落' }[key] ?? key);
		return typeof datum.value === 'number'
			? `${name} ${new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 4 }).format(datum.value)} ${textValue(datum.unit)}`
			: name;
	}
	function hasChartTarget(key: string) {
		return Boolean(
			onSelectIndicator &&
			(chartKey(key) || objectValue(analysis?.context?.evidence?.[key]).chart_key === 'price')
		);
	}
	function evidenceKeys(value: unknown): string[] {
		return Array.isArray(value)
			? value.filter((key): key is string => typeof key === 'string')
			: [];
	}
	function selectEvidence(key: string) {
		const indicator = chartKey(key);
		if (indicator) onSelectIndicator?.(indicator);
		document
			.getElementById('price-analysis')
			?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	}
	function statusLabel(key: string) {
		return (
			(
				{
					short_term: '短期',
					medium_term: '中期',
					long_term: '長期',
					momentum: '勢い',
					trend_strength: 'トレンドの強さ',
					overheating: '過熱感',
					volatility: '値動きの幅',
					volume_activity: '取引の活発さ',
					relative_strength: '市場との比較'
				} as Record<string, string>
			)[key] ?? key
		);
	}
	function statusText(value: unknown) {
		return (
			(
				{
					bullish: '上向き',
					bearish: '下向き',
					neutral: '中立',
					strengthening: '強まり',
					weakening: '弱まり',
					elevated: '高め',
					low: '低め',
					normal: '通常',
					above_average: '平均より上',
					below_average: '平均より下',
					mixed: '指標に差あり',
					unknown: '不明',
					not_applicable: '対象外'
				} as Record<string, string>
			)[textValue(value)] ?? '不明'
		);
	}
	onDestroy(() => {
		disposed = true;
		controller?.abort();
	});
</script>

{#snippet evidenceChips(keys: unknown)}
	{#if evidenceKeys(keys).length}
		<div class="ai-evidence" aria-label="分析に使った指標">
			{#each evidenceKeys(keys) as key (key)}
				{#if hasChartTarget(key)}
					<button type="button" onclick={() => selectEvidence(key)}>{evidenceLabel(key)} ↗</button>
				{:else}
					<span>{evidenceLabel(key)}</span>
				{/if}
			{/each}
		</div>
	{/if}
{/snippet}

<section class="panel ai-analysis" aria-labelledby={headingId}>
	<div class="ai-heading">
		<div>
			<h2 id={headingId}>{title}</h2>
			<p class="ai-description">{description}</p>
		</div>
		<div class="ai-actions">
			<a href={resolve('/ai-settings')}>AI設定</a>
			{#if analysisId}<a
					href={resolve(
						runDetailPath?.(analysisId) ?? `/analyses/${encodeURIComponent(analysisId)}`
					)}>分析の詳細</a
				>{/if}
		</div>
	</div>
	<div class="ai-toolbar">
		<button class="ai-run" type="button" disabled={busy || invalidRequest} onclick={runAnalysis}
			>{busy ? '分析中…' : completed ? '最新データで確認' : '分析する'}</button
		>
		{#if analysisId && !busy && !completed}<button
				class="ai-refresh"
				type="button"
				onclick={() => refresh()}>状態を確認</button
			>{/if}
		{#if statusMessage}<span role="status">{statusMessage}</span>{/if}
	</div>
	{#if errorMessage}<p class="ai-error" role="status">{errorMessage}</p>{/if}
	{#if analysis?.context?.session_date}<p class="ai-asof">
			対象取引日 {analysis.context.session_date} · {analysis.context.market === 'JP'
				? 'J-Quants'
				: 'EODHD'}
			{#if analysis.context.as_of}
				· 基準日時 {new Date(analysis.context.as_of).toLocaleString('ja-JP', {
					timeZone: 'Asia/Tokyo'
				})}（日本時間）
			{/if}
		</p>{/if}
	{#if completed && analysis?.result}
		{@const headlineSubject = comparisonNames(objectValue(analysis.result.headline).evidence_keys)}
		<div class="ai-result">
			<div class="ai-overview">
				{#if headlineSubject}<p class="ai-subject">{headlineSubject}</p>{/if}
				{#if headlineText}<h3>{headlineText}</h3>{/if}
				{#if summaryText}<p class="ai-summary">{summaryText}</p>{/if}
				{@render evidenceChips(objectValue(analysis.result.summary).evidence_keys)}
			</div>
			{#if aggregate}
				<MarketAnalysisEvidence
					evidence={analysis.context?.evidence ?? {}}
					focus={observations.map(({ indicator }) => textValue(indicator))}
				/>
			{:else}
				{#if knownStatuses.length}
					<h4 class="ai-section-title">指標が示す状態</h4>
					<div class="ai-status-list">
						{#each knownStatuses as { key, status, meaning, evidence } (key)}
							{@const names = comparisonNames(evidence)}
							<div>
								<span
									>{statusLabel(key)}{#if names}
										· {names}{/if}</span
								><strong>{statusText(status)}</strong>
								{#if meaning}<p>{meaning}</p>{/if}
							</div>
						{/each}
					</div>
				{/if}
				{#if observations.length}<h4 class="ai-section-title">データから分かること</h4>{/if}
				<div class="ai-sections">
					{#each observations as observation, index (`${textValue(observation.indicator)}-${index}`)}
						{@const names = comparisonNames(observation.evidence_keys)}
						<article class="ai-observation">
							<div class="ai-observation-heading">
								<h4>
									{[names, textValue(observation.indicator) || '観測'].filter(Boolean).join(' · ')}
								</h4>
								{#if typeof observation.fact === 'string'}<span>{observation.fact}</span>{/if}
							</div>
							{#if typeof observation.interpretation === 'string'}<p>
									{observation.interpretation}
								</p>{/if}
							{#if typeof observation.education_key === 'string' && educationKeys.has(observation.education_key)}
								<a href={resolve(`/learn${guideSource}#${observation.education_key}`)}
									>指標の読み方</a
								>
							{/if}
							{@render evidenceChips(observation.evidence_keys)}
						</article>
					{/each}
				</div>
			{/if}
			{#if conflicts.length}<section class="ai-note" aria-label="指標の食い違い">
					<h4>指標の食い違い</h4>
					<ul>
						{#each conflicts as conflict, index (`conflict-${index}`)}<li>
								{textValue(conflict.text)}
								{#if kind === 'comparison'}{@render evidenceChips(conflict.evidence_keys)}{/if}
							</li>{/each}
					</ul>
				</section>{/if}
			{#if watchpoints.length}<section class="ai-note" aria-label="今後確認できること">
					<h4>次に確認できること</h4>
					<ul>
						{#each watchpoints as point, index (`watch-${index}`)}<li>
								{textValue(point.text)}
								{@render evidenceChips(point.evidence_keys)}
							</li>{/each}
					</ul>
				</section>{/if}
			{#if limitations.length}<p class="ai-limitations">{limitations.join(' ')}</p>{/if}
		</div>
	{:else if analysis && ['queued', 'running'].includes(analysis.status)}<p
			class="ai-pending"
			role="status"
		>
			{displayStatus(analysis.status)}。この間も株価チャートは利用できます。
		</p>
	{:else if !errorMessage}<p class="ai-empty">
			分析を実行すると、指標の状態とその根拠をチャートと照らして確認できます。
		</p>{/if}
</section>

<style>
	.ai-analysis {
		margin-block: 16px;
		padding: clamp(16px, 2.5vw, 24px);
		color: var(--text);
	}
	.ai-heading {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 20px;
	}
	.ai-heading h2 {
		margin: 0;
		font-size: 1.35rem;
	}
	.ai-description,
	.ai-empty,
	.ai-pending,
	.ai-asof {
		color: var(--muted);
		font-size: 0.9rem;
	}
	.ai-subject {
		margin: 0 0 4px;
		color: var(--muted);
		font-size: 0.85rem;
	}
	.ai-description {
		margin: 7px 0 0;
	}
	.ai-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		white-space: nowrap;
		font-size: 0.86rem;
	}
	.ai-actions a {
		padding: 6px 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		color: var(--text);
	}
	.ai-toolbar {
		display: flex;
		align-items: center;
		gap: 12px;
		margin-top: 18px;
		font-size: 0.85rem;
		color: var(--muted);
	}
	.ai-run,
	.ai-refresh {
		min-height: 42px;
		border: 1px solid var(--border);
		border-radius: 9px;
		padding: 0 14px;
		color: var(--text);
		background: var(--surface);
		font: inherit;
		font-weight: 700;
		cursor: pointer;
	}
	.ai-run {
		color: var(--on-brand);
		background: var(--brand);
		border-color: var(--brand);
	}
	.ai-run:disabled {
		background: var(--panel-raised);
		border-color: var(--border);
		color: var(--muted);
		opacity: 1;
		cursor: not-allowed;
	}
	.ai-error,
	.ai-pending,
	.ai-empty {
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--panel-raised);
	}
	.ai-error {
		border-inline-start: 3px solid var(--brand);
	}
	.ai-result {
		margin-top: 20px;
	}
	.ai-result h3 {
		margin: 0;
		font-size: 1.2rem;
	}
	.ai-overview,
	.ai-observation {
		padding: 16px;
		border: 1px solid var(--border);
		border-radius: 12px;
	}
	.ai-overview {
		background: var(--panel-raised);
	}
	.ai-summary {
		margin-block: 8px;
		max-width: 76ch;
		line-height: 1.75;
	}
	.ai-status-list {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 10px;
	}
	.ai-status-list > div {
		display: grid;
		gap: 4px;
		align-content: start;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: 10px;
	}
	.ai-section-title {
		margin: 20px 0 10px;
		font-size: 1rem;
	}
	.ai-status-list span {
		color: var(--muted);
		font-size: 0.79rem;
	}
	.ai-status-list strong {
		font-size: 0.98rem;
	}
	.ai-status-list p {
		margin: 0;
		font-size: 0.82rem;
		line-height: 1.5;
	}
	.ai-sections {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
		gap: 12px;
	}
	.ai-observation-heading {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 8px;
	}
	.ai-observation h4,
	.ai-note h4 {
		margin: 0;
		font-size: 0.97rem;
	}
	.ai-observation-heading span {
		font-size: 0.86rem;
		color: var(--muted);
	}
	.ai-observation p,
	.ai-note li {
		line-height: 1.65;
	}
	.ai-evidence {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 7px;
		margin-top: 8px;
		font-size: 0.78rem;
		color: var(--muted);
	}
	.ai-evidence > :is(button, span) {
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 8px;
		overflow-wrap: anywhere;
	}
	.ai-evidence button {
		background: var(--surface);
		color: var(--brand);
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
	}
	.ai-note {
		margin-top: 18px;
	}
	.ai-note ul {
		padding-left: 20px;
	}
	.ai-limitations {
		font-size: 0.82rem;
		color: var(--muted);
	}
	@media (max-width: 900px) {
		.ai-status-list {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 640px) {
		.ai-heading {
			display: block;
		}
		.ai-actions {
			margin-top: 10px;
		}
		.ai-toolbar {
			flex-wrap: wrap;
		}
		.ai-status-list {
			grid-template-columns: 1fr;
		}
	}
</style>
