<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import StoredCloseChart from '$lib/insights/StoredCloseChart.svelte';
	import MarketAnalysisEvidence from '$lib/insights/MarketAnalysisEvidence.svelte';
	import { aiAnalysisErrorMessage } from '$lib/insights/ai-analysis-errors.ts';
	import type { AiRunDetailData } from '$lib/insights/ai-run-detail.ts';
	let { data, embedded = false }: { data: AiRunDetailData; embedded?: boolean } = $props();
	let running = $state(false);
	let feedback = $state('');
	let model = $state('');
	const marketAggregate = $derived(
		data.context.kind === 'market' || data.context.kind === 'sector'
	);
	const statuses: Record<string, string> = {
		queued: '待機中',
		running: '分析中',
		succeeded: '完了',
		blocked: '開始条件未達',
		failed: '失敗',
		canceled: '中止'
	};
	const adjustmentLabels: Record<string, string> = {
		raw: '未調整の株価',
		split_adjusted: '株式分割調整済み',
		market_aggregate: '市場集計値'
	};
	const usd = (pico: number) =>
		'$' + new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 }).format(pico / 1e12);
	function formatDate(value: string) {
		return new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
	}
	function evidenceLabel(key: string) {
		return key.replaceAll(/[_-]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
	}
	async function rerun() {
		if (running) return;
		running = true;
		feedback = '';
		try {
			const response = await fetch(resolve(`/api/v1/insights/analyses/${data.id}/rerun`), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
				body: JSON.stringify(model.trim() ? { model: model.trim() } : {})
			});
			const result = (await response.json()) as { id: string; error?: { message: string } };
			if (!response.ok) feedback = result.error?.message ?? '再分析を開始できませんでした。';
			else await goto(resolve('/analyses/[id]', { id: result.id }));
		} catch {
			feedback = '再分析を開始できませんでした。';
		} finally {
			running = false;
		}
	}
</script>

<div class="analysis-page" class:embedded>
	{#if !embedded}
		<nav class="breadcrumbs" aria-label="パンくずリスト">
			<a href={resolve('/analyses')}>分析履歴</a><span aria-hidden="true">/</span><span
				>分析結果</span
			>
		</nav>

		<header class="page-heading research-page-header">
			<div class="heading-copy">
				<p class="eyebrow">{data.context.market === 'JP' ? '日本市場' : '米国市場'}の分析</p>
				<h1>{data.result?.headline.text ?? '分析の詳細'}</h1>
				<p class="context-line">
					{data.context.session_date} · {data.context.subjects.join(' / ')}
				</p>
			</div>
			<span
				class="status-pill"
				class:complete={data.status === 'succeeded'}
				class:error={['failed', 'blocked', 'canceled'].includes(data.status)}
			>
				{statuses[data.status] ?? data.status}
			</span>
		</header>
	{/if}

	{#if data.result}
		<section class="panel summary-panel" aria-labelledby="summary-title">
			<div class="section-heading">
				<div>
					<p class="eyebrow">分析のまとめ</p>
					<h2 id="summary-title" class="research-section-title">
						{embedded ? data.result.headline.text : '今回の見方'}
					</h2>
				</div>
				{#if data.publishedAt}<small>公開 {formatDate(data.publishedAt)} JST</small>{/if}
			</div>
			<p class="summary-text">{data.result.summary.text}</p>
			<div class="context-tags">
				<span>保存データの対象日 {data.context.session_date}</span>
				<span
					>{adjustmentLabels[data.context.adjustment_basis] ?? data.context.adjustment_basis}</span
				>
				{#each data.context.datasets as dataset (dataset)}<span>{dataset}</span>{/each}
			</div>
		</section>

		{#if data.chart.length && !embedded}
			<section class="panel section" aria-labelledby="chart-title">
				<div class="section-heading">
					<div>
						<h2 id="chart-title" class="research-section-title">分析時の価格履歴</h2>
						<p>分析に使った保存済みの日足データです。</p>
					</div>
				</div>
				<div class="chart-grid">
					{#each data.chart as chart (chart.id)}
						<article class="chart-card">
							<h3>{chart.id}</h3>
							<StoredCloseChart
								points={chart.points}
								currency={data.context.market === 'JP' ? 'JPY' : 'USD'}
								locale="ja"
								label={chart.id + ' の終値'}
							/>
						</article>
					{/each}
				</div>
				{#if data.context.missing.length}<details class="missing-data">
						<summary>取得できなかったデータ {data.context.missing.length} 件</summary>
						<ul>
							{#each data.context.missing as item (`${item.key}-${item.reason}`)}<li>
									<strong>{evidenceLabel(item.key)}</strong> · {item.reason}
								</li>{/each}
						</ul>
					</details>{/if}
			</section>
		{/if}

		<section
			class="panel section"
			aria-labelledby={marketAggregate ? undefined : 'observations-title'}
		>
			{#if marketAggregate}
				<MarketAnalysisEvidence
					evidence={data.context.evidence}
					focus={data.result.observations.map(({ indicator }) => indicator)}
				/>
			{:else}
				<div class="section-heading">
					<div>
						<h2 id="observations-title" class="research-section-title">観測したこと</h2>
						<p>数値から確認できる状態と、その一般的な読み方です。</p>
					</div>
				</div>
				{#if data.result.observations.length}
					<div class="observation-grid">
						{#each data.result.observations as observation, index (`${observation.indicator}-${index}`)}
							<article class="observation-card">
								<div class="observation-heading">
									<h3>{observation.indicator}</h3>
									<span>{observation.fact}</span>
								</div>
								<p>{observation.interpretation}</p>
								{#if observation.evidence_keys.length}
									<dl class="evidence-list" aria-label="確認した数値">
										{#each observation.evidence_keys as key (key)}
											{@const value = data.context.evidence[key]}
											{#if value}<div>
													<dt>{evidenceLabel(key)}</dt>
													<dd>
														{value.value === null
															? '未取得'
															: `${value.value.toLocaleString('ja-JP')} ${value.unit}`}<small
															>{value.session_date}</small
														>
													</dd>
												</div>{/if}
										{/each}
									</dl>
								{/if}
							</article>
						{/each}
					</div>
				{:else}
					<p class="empty-state">
						この分析には個別の観測項目がありません。上のまとめを確認してください。
					</p>
				{/if}
			{/if}
			{#if data.result.limitations.length}
				<aside class="limitations" aria-labelledby="limitations-title">
					<h3 id="limitations-title">読み取るときの注意</h3>
					<ul>
						{#each data.result.limitations as limit, index (`limit-${index}`)}<li>
								{limit}
							</li>{/each}
					</ul>
				</aside>
			{/if}
		</section>
	{:else}
		<section class="panel result-state" aria-live="polite">
			<div class="state-icon" aria-hidden="true">{data.error ? '!' : '…'}</div>
			<div>
				<h2 class="research-section-title">
					{data.error
						? '分析を完了できませんでした'
						: data.status === 'queued' || data.status === 'running'
							? '分析を処理しています'
							: '分析結果を準備しています'}
				</h2>
				<p>
					{data.error
						? aiAnalysisErrorMessage(data.error) || '分析の状態を確認できませんでした。'
						: '株価と指標の確認が終わると、このページに分析結果が表示されます。'}
				</p>
				{#if !data.error}<button class="button" type="button" onclick={() => invalidateAll()}
						>状態を更新</button
					>{/if}
			</div>
		</section>
	{/if}

	{#if embedded}
		<details class="panel section advanced-details">
			<summary>分析の実行情報と追加の根拠</summary>
			<div class="advanced-content">
				<p>
					保存データの対象日 {data.context.session_date} · {adjustmentLabels[
						data.context.adjustment_basis
					] ?? data.context.adjustment_basis}
				</p>
				{#if data.publishedAt}<p>分析結果の保存日時 {formatDate(data.publishedAt)} JST</p>{/if}
				{#if data.context.datasets.length}<p>
						利用データ {data.context.datasets.join(' · ')}
					</p>{/if}
				{#if data.context.missing.length}<details class="missing-data">
						<summary>取得できなかったデータ {data.context.missing.length} 件</summary>
						<ul>
							{#each data.context.missing as item (`${item.key}-${item.reason}`)}<li>
									<strong>{evidenceLabel(item.key)}</strong> · {item.reason}
								</li>{/each}
						</ul>
					</details>{/if}
				{#if data.previous}<div class="embedded-previous">
						<h3>同じ入力の前回分析</h3>
						<strong>{data.previous.headline ?? '前回の結果は未公開'}</strong
						>{#if data.previous.summary}<p>{data.previous.summary}</p>{/if}<a
							href={resolve('/analyses/[id]', { id: data.previous.id })}>前回の根拠と費用を見る →</a
						>
					</div>{/if}
				{#if data.calls.length}<h3>API呼び出しと費用</h3>
					<div class="call-list">
						{#each data.calls as call, index (`${call.requested_at}-${index}`)}<article
								class="call-row"
							>
								<div>
									<strong>{call.model}</strong><span>{call.provider} · {call.purpose}</span>
								</div>
								<span class="call-status">{statuses[call.status] ?? call.status}</span><strong
									class="call-cost"
									>{call.cost_pico === null ? '費用未確定' : usd(call.cost_pico)}</strong
								>
							</article>{/each}
					</div>{/if}
				<div class="embedded-rerun">
					<h3>同じデータで再分析</h3>
					<p>新しい実行として保存します。許可された接続と予算がある場合、費用が発生します。</p>
					<div class="rerun-controls">
						<label
							>モデルID（任意）<input
								bind:value={model}
								placeholder="設定中のモデルを使う"
							/></label
						><button
							class="button primary"
							type="button"
							onclick={rerun}
							disabled={running || data.status === 'queued' || data.status === 'running'}
							>{running ? '開始しています…' : '再分析'}</button
						>
					</div>
					{#if feedback}<p class="feedback" role="status">{feedback}</p>{/if}
				</div>
			</div>
		</details>
	{/if}
	{#if !embedded && data.previous}
		<details class="panel section previous-section">
			<summary
				><span
					><strong>同じ入力の前回分析と比較</strong><small>過去の結果を確認できます</small></span
				><span aria-hidden="true">⌄</span></summary
			>
			<div class="previous-body">
				<h2 class="research-section-title">{data.previous.headline ?? '前回の結果は未公開'}</h2>
				{#if data.previous.model}<p>使用モデル · {data.previous.model}</p>{/if}
				{#if data.previous.summary}<p>{data.previous.summary}</p>{/if}
				<a href={resolve('/analyses/[id]', { id: data.previous.id })}>前回の根拠と費用を見る →</a>
			</div>
		</details>
	{/if}

	{#if !embedded}
		<section class="panel section" aria-labelledby="calls-title">
			<div class="section-heading">
				<div>
					<h2 id="calls-title" class="research-section-title">API呼び出し</h2>
					<p>この分析に関連する実行と費用です。</p>
				</div>
				<a href={resolve('/ai-costs')}>利用状況と費用を見る →</a>
			</div>
			{#if data.calls.length}
				<div class="call-list">
					{#each data.calls as call, index (`${call.requested_at}-${index}`)}
						<article class="call-row">
							<div><strong>{call.model}</strong><span>{call.provider} · {call.purpose}</span></div>
							<span class="call-status">{statuses[call.status] ?? call.status}</span>
							<strong class="call-cost"
								>{call.cost_pico === null ? '費用未確定' : usd(call.cost_pico)}</strong
							>
						</article>
					{/each}
				</div>
			{:else}<p class="empty-state">API呼び出しは記録されていません。</p>{/if}
		</section>

		<section class="panel section rerun-section" aria-labelledby="rerun-title">
			<div class="section-heading">
				<div>
					<h2 id="rerun-title" class="research-section-title">同じデータで再分析</h2>
					<p>新しい実行として保存します。許可された接続と予算がある場合、費用が発生します。</p>
				</div>
			</div>
			<div class="rerun-controls">
				<label
					>モデルID（任意）<input bind:value={model} placeholder="設定中のモデルを使う" /></label
				>
				<button
					class="button primary"
					type="button"
					onclick={rerun}
					disabled={running || data.status === 'queued' || data.status === 'running'}
					>{running ? '開始しています…' : '再分析'}</button
				>
			</div>
			{#if feedback}<p class="feedback" role="status">{feedback}</p>{/if}
		</section>
	{/if}
</div>

<style>
	.analysis-page {
		max-width: 1200px;
		margin-inline: auto;
	}
	.analysis-page.embedded {
		max-width: none;
		margin: 0;
	}
	h1,
	h2,
	h3,
	p {
		margin: 0;
	}
	.breadcrumbs {
		display: flex;
		gap: 9px;
		align-items: center;
		margin-block-end: 18px;
		color: var(--muted);
		font-size: 0.9rem;
	}
	.page-heading,
	.section-heading {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 20px;
	}
	.page-heading {
		margin-block-end: 20px;
	}
	.heading-copy {
		min-width: 0;
	}
	.eyebrow {
		margin-block-end: 5px;
		color: var(--brand);
		font-size: 0.78rem;
		font-weight: 700;
		letter-spacing: 0.03em;
	}
	.page-heading h1 {
		line-height: 1.25;
		overflow-wrap: anywhere;
	}
	.context-line {
		margin-block-start: 8px;
		color: var(--muted);
	}
	.status-pill {
		flex: none;
		padding: 5px 11px;
		border-radius: 999px;
		background: var(--panel-raised);
		color: var(--muted);
		font-size: 0.88rem;
		font-weight: 650;
	}
	.status-pill.complete {
		background: color-mix(in srgb, var(--positive, var(--brand)) 14%, var(--surface));
		color: var(--positive, var(--brand));
	}
	.status-pill.error {
		background: color-mix(in srgb, var(--negative) 12%, var(--surface));
		color: var(--negative);
	}
	.panel {
		border: 1px solid var(--border);
		border-radius: 14px;
		background: var(--surface);
	}
	.section {
		margin-block: 16px;
		padding: clamp(16px, 2.5vw, 24px);
	}
	.section-heading {
		align-items: center;
		margin-block-end: 16px;
	}
	.section-heading p,
	.section-heading small {
		margin-block-start: 5px;
		color: var(--muted);
		line-height: 1.5;
	}
	.summary-panel {
		margin-block-end: 16px;
		padding: clamp(18px, 3vw, 28px);
		background: var(--panel-raised);
	}
	.summary-text {
		max-width: 920px;
		font-size: clamp(1.08rem, 1.8vw, 1.3rem);
		line-height: 1.8;
	}
	.context-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-block-start: 18px;
	}
	.context-tags span {
		padding: 5px 9px;
		border: 1px solid var(--border);
		border-radius: 999px;
		color: var(--muted);
		font-size: 0.85rem;
	}
	.chart-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 14px;
	}
	.chart-card {
		min-width: 0;
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 10px;
	}
	.chart-card h3 {
		margin-block-end: 10px;
	}
	.missing-data {
		margin-block-start: 14px;
		padding: 12px;
		border-radius: 8px;
		background: var(--bg);
	}
	.missing-data summary,
	.previous-section summary {
		cursor: pointer;
		font-weight: 650;
	}
	.missing-data ul,
	.limitations ul {
		margin-block: 10px 0;
		padding-inline-start: 22px;
	}
	.observation-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 12px;
	}
	.observation-card {
		display: grid;
		align-content: start;
		gap: 12px;
		min-width: 0;
		padding: 16px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--surface);
	}
	.observation-heading {
		display: grid;
		gap: 6px;
	}
	.observation-heading span {
		color: var(--brand);
		font-weight: 650;
	}
	.observation-card > p {
		line-height: 1.65;
	}
	.evidence-list {
		display: grid;
		gap: 8px;
		margin: 0;
		padding-block-start: 10px;
		border-block-start: 1px solid var(--border);
	}
	.evidence-list div {
		display: flex;
		justify-content: space-between;
		gap: 12px;
	}
	.evidence-list dt {
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.evidence-list dd {
		display: grid;
		justify-items: end;
		gap: 2px;
		margin: 0;
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.evidence-list small {
		color: var(--muted);
		font-size: 0.8rem;
	}
	.limitations {
		margin-block-start: 16px;
		padding: 14px 16px;
		border-inline-start: 3px solid var(--border);
		border-radius: 0 8px 8px 0;
		background: var(--bg);
	}
	.limitations h3 {
		font-size: 1rem;
	}
	.limitations li {
		margin-block-start: 5px;
		line-height: 1.5;
	}
	.empty-state {
		padding: 16px;
		border-radius: 9px;
		background: var(--bg);
		color: var(--muted);
		line-height: 1.55;
	}
	.result-state {
		display: flex;
		align-items: flex-start;
		gap: 16px;
		margin-block-end: 16px;
		padding: 22px;
	}
	.result-state h2 {
		margin-block-end: 6px;
	}
	.result-state p {
		margin-block-end: 12px;
		color: var(--muted);
		line-height: 1.6;
	}
	.state-icon {
		display: grid;
		flex: none;
		width: 34px;
		height: 34px;
		place-items: center;
		border-radius: 50%;
		background: var(--panel-raised);
		color: var(--brand);
		font-weight: 750;
	}
	.previous-section {
		overflow: hidden;
	}
	.previous-section > summary {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 16px;
		padding: 17px 20px;
		list-style: none;
	}
	.previous-section > summary::-webkit-details-marker {
		display: none;
	}
	.previous-section summary span:first-child {
		display: grid;
		gap: 4px;
	}
	.previous-section summary small {
		color: var(--muted);
		font-weight: 400;
	}
	.previous-body {
		padding: 0 20px 20px;
	}
	.previous-body h2 {
		margin-block-end: 8px;
		font-size: 1.1rem;
	}
	.previous-body p {
		margin-block: 6px;
		color: var(--muted);
		line-height: 1.55;
	}
	.previous-body a {
		display: inline-block;
		margin-block-start: 8px;
	}
	.call-list {
		display: grid;
	}
	.call-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto auto;
		align-items: center;
		gap: 16px;
		padding: 13px 4px;
		border-block-start: 1px solid var(--border);
	}
	.call-row > div {
		display: grid;
		gap: 4px;
		min-width: 0;
	}
	.call-row > div span,
	.call-status {
		color: var(--muted);
		font-size: 0.88rem;
	}
	.call-row > div strong {
		overflow-wrap: anywhere;
	}
	.call-cost {
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
	}
	.rerun-controls {
		display: grid;
		grid-template-columns: minmax(220px, 1fr) auto;
		align-items: end;
		gap: 14px;
	}
	.rerun-controls label {
		display: grid;
		gap: 6px;
	}
	.rerun-controls input {
		width: 100%;
		min-height: 42px;
		padding: 8px 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		font: inherit;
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

	.advanced-details {
		padding: 16px 20px;
	}
	.advanced-details > summary {
		cursor: pointer;
		font-weight: 650;
	}
	.advanced-content {
		display: grid;
		gap: 12px;
		padding-block-start: 14px;
		color: var(--muted);
	}
	.advanced-content h3 {
		margin-block-start: 8px;
		color: var(--text);
		font-size: 1rem;
	}
	.embedded-previous,
	.embedded-rerun {
		display: grid;
		gap: 8px;
		padding-block-start: 12px;
		border-block-start: 1px solid var(--border);
	}
	.embedded-previous strong {
		color: var(--text);
	}
	.embedded-previous p,
	.embedded-rerun > p {
		line-height: 1.55;
	}
	.feedback {
		margin-block-start: 12px;
		padding: 11px 13px;
		border-radius: 8px;
		background: var(--bg);
		color: var(--muted);
	}
	@media (max-width: 760px) {
		.chart-grid,
		.observation-grid {
			grid-template-columns: 1fr;
		}
	}
	@media (max-width: 600px) {
		.page-heading,
		.section-heading {
			align-items: flex-start;
			flex-direction: column;
		}
		.status-pill {
			align-self: flex-start;
		}
		.section-heading small {
			margin-block-start: 0;
		}
		.call-row {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 6px 12px;
		}
		.call-row > div {
			grid-column: 1 / -1;
		}
		.call-cost {
			grid-column: 2;
			grid-row: 2;
		}
		.call-status {
			grid-column: 1;
			grid-row: 2;
		}
		.rerun-controls {
			grid-template-columns: 1fr;
		}
	}
</style>
