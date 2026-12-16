<script lang="ts">
	import { resolve } from '$app/paths';
	let { data } = $props();
	const labels: Record<string, string> = {
		provider_reported: 'API報告額',
		calculated_from_usage: '使用量から算出',
		estimated: '推定',
		unknown: '未確定'
	};
	const axisLabels: Record<string, string> = {
		provider: 'プロバイダー',
		model: 'モデル',
		task: 'タスク',
		purpose: '呼び出し目的',
		status: '状態'
	};
	const usd = (value: string | null) =>
		value === null
			? '未確定'
			: '$' + new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 }).format(Number(value));
	const maxAmount = $derived(
		data.groups.reduce((max, group) => Math.max(max, group.amount ?? 0), 0)
	);
	function download() {
		const cell = (value: unknown) => {
			const text = String(value ?? '');
			return '"' + (/^[=+@\-\t\r]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
		};
		const rows = [
			['日時 UTC', 'プロバイダー', 'モデル', 'タスク', '呼び出し目的', '状態', 'USD', '確度'],
			...data.ledger.map((call) => [
				call.requested_at,
				call.provider,
				call.model,
				call.kind,
				call.purpose,
				call.status,
				call.usd,
				call.cost_basis
			])
		];
		const url = URL.createObjectURL(
			new Blob(['\ufeff' + rows.map((row) => row.map(cell).join(',')).join('\r\n')], {
				type: 'text/csv;charset=utf-8'
			})
		);
		const link = document.createElement('a');
		link.href = url;
		link.download = 'trendivis-ai-calls.csv';
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
</script>

<svelte:head><title>AI利用状況と費用 · Trendivis</title></svelte:head>

<div class="ai-costs-page">
	<header class="page-heading research-page-header">
		<div>
			<h1>AI利用状況と費用</h1>
			<p>AI分析の費用とAPI呼び出しを、日本時間で確認できます。</p>
		</div>
		<a class="settings-link" href={resolve('/ai-settings')}>AI設定を見る →</a>
	</header>

	<section class="summary-grid" aria-label="選択した期間の利用状況">
		<article class="summary-card">
			<span>金額が記録された費用</span>
			<strong>{usd(data.knownUsd)}</strong>
			<small>{data.from} 〜 {data.to} · 選択した条件</small>
		</article>
		<article class="summary-card">
			<span>未確定の費用</span>
			<strong>{data.unknown.toLocaleString()} 件</strong>
			<small>費用額を確認できない呼び出し</small>
		</article>
		<article class="summary-card">
			<span>API呼び出し</span>
			<strong>{data.callCount.toLocaleString()} 回</strong>
			<small>選択した期間と条件に一致</small>
		</article>
	</section>

	{#if data.budget}
		<aside class="budget-note" aria-label="設定されている予算上限">
			<div>
				<strong>設定中の予算上限</strong>
				<p>下記は日次・月次の上限です。上の費用集計は選択した期間の実績です。</p>
			</div>
			<dl>
				<div>
					<dt>日次</dt>
					<dd>{usd(data.budget.daily)}</dd>
				</div>
				<div>
					<dt>月次</dt>
					<dd>{usd(data.budget.monthly)}</dd>
				</div>
			</dl>
		</aside>
	{/if}

	<section class="panel section" aria-labelledby="filters-title">
		<div class="section-heading">
			<div>
				<h2 id="filters-title" class="research-section-title">集計条件</h2>
				<p>期間と条件を選んで、内訳と明細を絞り込みます。</p>
			</div>
		</div>
		<form method="GET" class="filters">
			<label
				>集計単位<select name="period" value={data.period}>
					<option value="day">日ごと</option><option value="month">月ごと</option>
				</select></label
			>
			<label>開始日<input name="from" type="date" value={data.from} /></label>
			<label>終了日<input name="to" type="date" value={data.to} /></label>
			<label
				>内訳<select name="groupBy" value={data.axis}>
					<option value="provider">プロバイダー</option>
					<option value="model">モデル</option>
					<option value="task">タスク</option>
					<option value="purpose">呼び出し目的</option>
					<option value="status">状態</option>
				</select></label
			>
			<details class="filter-details" open={Object.values(data.filters).some(Boolean)}>
				<summary>モデルや状態でさらに絞る</summary>
				<div class="filters">
					<label
						>プロバイダー<input
							name="provider"
							value={data.filters.provider ?? ''}
							placeholder="例 openrouter"
						/></label
					>
					<label
						>モデルID<input
							name="model"
							value={data.filters.model ?? ''}
							placeholder="例 openai/gpt-5-mini"
						/></label
					>
					<label>タスク<input name="task" value={data.filters.task ?? ''} /></label>
					<label>呼び出し目的<input name="purpose" value={data.filters.purpose ?? ''} /></label>
					<label>状態<input name="status" value={data.filters.status ?? ''} /></label>
				</div>
			</details>
			<button class="button primary" type="submit">この条件で表示</button>
		</form>
	</section>

	<section class="panel section" aria-labelledby="breakdown-title">
		<div class="section-heading">
			<div>
				<h2 id="breakdown-title" class="research-section-title">費用の内訳</h2>
				<p>
					{data.period === 'day' ? '日ごと' : '月ごと'}に{axisLabels[data.axis] ??
						data.axis}で集計しています。
				</p>
			</div>
		</div>
		{#if data.groups.length}
			<ul class="breakdown-list">
				{#each data.groups as group (`${group.bucket}-${group.axis}-${group.basis}`)}
					<li class="breakdown-row">
						<div class="breakdown-heading">
							<div class="breakdown-name">
								<strong>{group.axis}</strong><span>{group.bucket}</span>
							</div>
							<strong class="breakdown-amount">{usd(group.usd)}</strong>
						</div>
						<div class="bar-track" aria-hidden="true">
							<span
								class="bar"
								style:width={group.amount !== null && maxAmount > 0
									? (group.amount / maxAmount) * 100 + '%'
									: '0%'}
							></span>
						</div>
						<div class="breakdown-meta">
							<span>{group.calls.toLocaleString()} 回</span>
							<span
								>トークン {group.tokens === null ? '未確定' : group.tokens.toLocaleString()}</span
							>
							<span>{labels[group.basis] ?? '未確定'}</span>
						</div>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="empty-state">この条件に一致するAPI呼び出しはありません。</p>
		{/if}
	</section>

	<section class="panel section" aria-labelledby="calls-title">
		<div class="section-heading calls-heading">
			<div>
				<h2 id="calls-title" class="research-section-title">API呼び出し明細</h2>
				<p>各行から分析結果を開けます。</p>
			</div>
			<button class="button" type="button" onclick={download} disabled={!data.ledger.length}>
				明細をCSVで保存
			</button>
		</div>
		{#if data.callCount > data.ledger.length}
			<p class="result-count">
				最新 {data.ledger.length.toLocaleString()} 件を表示しています。全 {data.callCount.toLocaleString()}
				件は上の集計に含まれます。
			</p>
		{/if}
		{#if data.ledger.length}
			<div class="table-wrap">
				<table>
					<thead
						><tr
							><th scope="col">日時（日本時間）</th><th scope="col">モデル・タスク</th><th
								scope="col">目的</th
							><th scope="col">状態</th><th scope="col">費用</th><th scope="col">費用の根拠</th></tr
						></thead
					>
					<tbody>
						{#each data.ledger as call (call.id)}
							<tr>
								<td
									>{new Date(call.requested_at).toLocaleString('ja-JP', {
										timeZone: 'Asia/Tokyo'
									})}</td
								>
								<td
									><a href={resolve('/analyses/[id]', { id: call.run_id })}>{call.model}</a><small
										>{call.provider} · {call.kind}</small
									></td
								>
								<td>{call.purpose}</td>
								<td>{call.status}</td>
								<td class="cost-cell">{usd(call.usd)}</td>
								<td>{labels[call.cost_basis] ?? '未確定'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<p class="empty-state">この条件に一致する呼び出し明細はありません。</p>
		{/if}
	</section>
</div>

<style>
	.ai-costs-page {
		max-width: 1200px;
		margin-inline: auto;
	}
	h1,
	h2,
	p {
		margin: 0;
	}
	.page-heading,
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
	.section-heading p {
		margin-block-start: 6px;
		color: var(--muted);
		line-height: 1.55;
	}
	.settings-link {
		flex: none;
	}
	.summary-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 14px;
		margin-block-end: 16px;
	}
	.summary-card {
		display: grid;
		align-content: start;
		gap: 8px;
		min-width: 0;
		padding: 18px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--surface);
	}
	.summary-card > span,
	.summary-card small {
		color: var(--muted);
	}
	.summary-card strong {
		font-size: clamp(1.35rem, 2.4vw, 1.85rem);
		line-height: 1.2;
		font-variant-numeric: tabular-nums;
		overflow-wrap: anywhere;
	}
	.summary-card small {
		line-height: 1.4;
	}
	.budget-note {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 18px;
		margin-block-end: 16px;
		padding: 16px 18px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--panel-raised);
	}
	.budget-note p {
		margin-block-start: 4px;
		color: var(--muted);
		font-size: 0.9rem;
		line-height: 1.45;
	}
	.budget-note dl {
		display: flex;
		gap: 24px;
		margin: 0;
	}
	.budget-note dl div {
		display: grid;
		gap: 3px;
	}
	.budget-note dt {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.budget-note dd {
		margin: 0;
		font-weight: 650;
		font-variant-numeric: tabular-nums;
	}
	.section {
		margin-block: 16px;
		padding: clamp(16px, 2.5vw, 24px);
	}
	.section-heading {
		margin-block-end: 18px;
	}
	.filters {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: end;
		gap: 14px;
	}
	.filters label {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	.filter-details {
		grid-column: 1 / -1;
	}
	.filter-details summary {
		width: fit-content;
		color: var(--brand);
		cursor: pointer;
	}
	.filter-details .filters {
		margin-top: 12px;
	}
	.filters input,
	.filters select {
		width: 100%;
		min-width: 0;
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
	.breakdown-list {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.breakdown-row {
		display: grid;
		gap: 10px;
		min-width: 0;
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--surface);
	}
	.breakdown-heading,
	.breakdown-meta {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
	}
	.breakdown-name {
		display: grid;
		gap: 3px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.breakdown-name span,
	.breakdown-meta {
		color: var(--muted);
		font-size: 0.9rem;
	}
	.breakdown-amount {
		font-variant-numeric: tabular-nums;
	}
	.bar-track {
		height: 7px;
		overflow: hidden;
		border-radius: 999px;
		background: var(--bg);
	}
	.bar {
		display: block;
		height: 100%;
		border-radius: inherit;
		background: var(--brand);
	}
	.breakdown-meta {
		justify-content: flex-start;
		flex-wrap: wrap;
		font-size: 0.84rem;
	}
	.empty-state {
		padding: 18px;
		border-radius: 10px;
		background: var(--bg);
		color: var(--muted);
	}
	.calls-heading {
		align-items: center;
	}
	.result-count {
		margin-block-end: 14px;
		color: var(--muted);
		font-size: 0.92rem;
	}
	.table-wrap {
		overflow: auto;
	}
	table {
		width: 100%;
		border-collapse: collapse;
	}
	th,
	td {
		padding: 11px 10px;
		border-bottom: 1px solid var(--border);
		text-align: start;
		vertical-align: top;
	}
	th {
		color: var(--muted);
		font-size: 0.88rem;
		font-weight: 600;
		white-space: nowrap;
	}
	td small {
		display: block;
		margin-block-start: 4px;
		color: var(--muted);
	}
	.cost-cell {
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	@media (max-width: 900px) {
		.filters {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 640px) {
		.page-heading,
		.section-heading,
		.budget-note {
			flex-direction: column;
		}
		.settings-link {
			align-self: flex-start;
		}
		.summary-grid,
		.filters,
		.breakdown-list {
			grid-template-columns: 1fr;
		}
		.budget-note dl {
			width: 100%;
			justify-content: space-between;
		}
		.calls-heading {
			align-items: flex-start;
		}
		.table-wrap {
			margin-inline: -4px;
		}
		table {
			min-width: 720px;
		}
	}
</style>
