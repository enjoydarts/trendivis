<script lang="ts">
	import { resolve } from '$app/paths';
	import AiAnalysisPanel from '$lib/insights/AiAnalysisPanel.svelte';
	import type { PageProps } from './$types';
	let { data }: PageProps = $props();
	let historicalMarket = $state<'JP' | 'US'>('JP');
	let historicalDate = $state('');
	let historicalSubjectsText = $state('');
	let historicalRequest = $state<{ market: 'JP' | 'US'; subjects: string[]; asOf: string } | null>(
		null
	);
	let historicalError = $state('');
	function prepareHistorical(event: SubmitEvent) {
		event.preventDefault();
		historicalError = '';
		const subjects = [
			...new Set(
				historicalSubjectsText
					.split(/[\s,、]+/)
					.map((value) => value.trim())
					.filter(Boolean)
			)
		];
		if (!/^\d{4}-\d{2}-\d{2}$/.test(historicalDate) || !subjects.length || subjects.length > 5) {
			historicalError = '基準日と銘柄ID（1〜5件）を入力してください。';
			return;
		}
		const asOf = new Date(`${historicalDate}T23:59:59.999+09:00`);
		if (!Number.isFinite(asOf.valueOf()) || asOf > new Date()) {
			historicalError = '過去の取引日を選んでください。';
			return;
		}
		historicalRequest = { market: historicalMarket, subjects, asOf: asOf.toISOString() };
	}
	const statusLabels: Record<string, string> = {
		queued: '待機中',
		running: '分析中',
		succeeded: '完了',
		blocked: '開始条件未達',
		failed: '失敗',
		canceled: '中止'
	};
	const kindLabels: Record<string, string> = {
		market: '市場',
		index: '指数',
		sector: '業種',
		instrument: '銘柄',
		comparison: '比較',
		historical: '過去時点'
	};
</script>

<svelte:head><title>分析履歴 · Trendivis</title></svelte:head>
<div class="analyses-page">
	<header class="page-heading research-page-header">
		<div>
			<h1>分析履歴</h1>
			<p>過去の解説と、そのときに使った株価・根拠を確認できます。</p>
		</div>
		<nav class="page-actions" aria-label="AI関連画面">
			{#if data.renewalEnabled}<a href={resolve('/review')}>観察と振り返り →</a>{/if}
			<a href={resolve('/ai-costs')}>AI利用状況と費用 →</a>
			<a href={resolve('/ai-settings')}>AI設定 →</a>
		</nav>
	</header>
	<section class="panel section" aria-labelledby="filters-heading">
		<div class="section-heading">
			<div>
				<h2 id="filters-heading" class="research-section-title">履歴を絞り込む</h2>
				<p>対象や取引日から、見たい分析を探せます。</p>
			</div>
		</div>
		<form method="GET" class="filters">
			<label
				>対象 <input
					name="subject"
					value={data.filters.subject ?? ''}
					placeholder="銘柄ID・業種コード"
				/></label
			>
			<label
				>市場 <select name="market" value={data.filters.market ?? ''}
					><option value="">すべて</option><option>JP</option><option>US</option></select
				></label
			>
			<label
				>対象取引日 <input type="date" name="session" value={data.filters.session ?? ''} /></label
			>
			<label
				>種別
				<select name="kind" value={data.filters.kind ?? ''}>
					<option value="">すべて</option>
					{#each Object.entries(kindLabels) as [kind, label] (kind)}<option value={kind}
							>{label}</option
						>{/each}
				</select>
			</label>
			<label>モデルID <input name="model" value={data.filters.model ?? ''} /></label>
			<label
				>状態 <select name="status" value={data.filters.status ?? ''}
					><option value="">すべて</option
					>{#each Object.entries(statusLabels) as [key, label] (key)}<option value={key}
							>{label}</option
						>{/each}</select
				></label
			>
			<button class="button primary" type="submit">この条件で表示</button>
		</form>
	</section>
	<section class="panel section historical-entry" aria-labelledby="historical-heading">
		<div class="section-heading">
			<div>
				<h2 id="historical-heading" class="research-section-title">過去の日付で分析</h2>
				<p>
					基準日の日本時間23時59分までに保存された直近の確定データを使います。銘柄IDは銘柄詳細のURLで確認できます。
				</p>
			</div>
		</div>
		<form class="historical-form" onsubmit={prepareHistorical}>
			<label
				>市場 <select bind:value={historicalMarket}
					><option value="JP">日本</option><option value="US">米国</option></select
				></label
			>
			<label>基準日 <input type="date" bind:value={historicalDate} required /></label>
			<label class="historical-subjects"
				>銘柄ID（1〜5件、カンマ区切り） <input
					bind:value={historicalSubjectsText}
					placeholder="例 jquants:7203"
					maxlength="700"
					required
				/></label
			>
			<button class="button primary" type="submit">過去時点分析を準備</button>
		</form>
		{#if historicalError}<p role="alert">{historicalError}</p>{/if}
		{#if historicalRequest}
			{#key `${historicalRequest.market}-${historicalRequest.asOf}-${historicalRequest.subjects.join(',')}`}
				<AiAnalysisPanel
					kind="historical"
					market={historicalRequest.market}
					subjects={historicalRequest.subjects}
					asOf={historicalRequest.asOf}
					title="過去時点の分析"
				/>
			{/key}
		{/if}
	</section>
	<section class="panel section history-section" aria-labelledby="history-heading">
		<div class="section-heading">
			<div>
				<h2 id="history-heading" class="research-section-title">保存した分析</h2>
				<p>分析結果、対象日、費用を確認できます。</p>
			</div>
		</div>
		{#if data.items.length}
			<div class="table-wrap">
				<table>
					<thead
						><tr><th>分析</th><th>対象取引日</th><th>モデル</th><th>状態</th><th>費用</th></tr
						></thead
					>
					<tbody>
						{#each data.items as item (item.id)}
							<tr>
								<td
									><a href={resolve('/analyses/[id]', { id: item.id })}
										>{item.headline ?? (item.subject || item.market + ' 市場')}</a
									><small
										>{new Date(item.requested_at).toLocaleString('ja-JP', {
											timeZone: 'Asia/Tokyo'
										})} JST</small
									></td
								>
								<td>{item.session}</td><td class="model-cell">{item.model ?? '未設定'}</td><td
									><span class="status-badge" data-status={item.status}
										>{statusLabels[item.status] ?? item.status}</span
									></td
								>
								<td
									>{item.cost_pico === null
										? item.unknown_calls
											? '未確定'
											: '—'
										: `$${(item.cost_pico / 1e12).toFixed(6)}${item.unknown_calls ? ' ＋ 未確定' : ''}`}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if data.next}<a class="next-page" href={resolve(`/analyses?${data.next}`)}>次の25件 →</a
				>{/if}
		{:else}
			<p class="empty-state">条件に一致する分析はありません。</p>
		{/if}
	</section>
</div>

<style>
	.analyses-page {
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
	.page-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 12px 18px;
		white-space: nowrap;
	}
	.page-actions a,
	.next-page {
		color: var(--brand);
	}
	.section {
		margin-block: 16px;
		padding: clamp(16px, 2.5vw, 24px);
	}
	.section-heading {
		margin-block-end: 18px;
	}
	.historical-entry {
		background: var(--panel-raised);
	}
	.historical-form {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: end;
		gap: 14px;
	}
	.historical-form label {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	.historical-subjects {
		grid-column: span 2;
	}
	.filters {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: end;
		gap: 14px;
	}
	.filters label,
	.historical-form label {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	.filters input,
	.filters select,
	.historical-form input,
	.historical-form select {
		width: 100%;
		min-width: 0;
		min-height: 42px;
		padding: 8px 10px;
		color: var(--text);
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 8px;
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
	.table-wrap {
		overflow: auto;
	}
	table {
		width: 100%;
		border-collapse: collapse;
		text-align: left;
		text-align: start;
	}
	th,
	td {
		padding: 11px 10px;
		border-bottom: 1px solid var(--border);
		vertical-align: top;
	}
	th {
		color: var(--muted);
		font-size: 0.88rem;
		font-weight: 600;
		white-space: nowrap;
	}
	td:first-child a {
		color: var(--brand);
		font-weight: 650;
		text-decoration: none;
	}
	td:first-child a:hover {
		text-decoration: underline;
	}
	.model-cell {
		overflow-wrap: anywhere;
	}
	small {
		display: block;
		margin-block-start: 4px;
		color: var(--muted);
	}
	.status-badge {
		display: inline-flex;
		padding: 4px 9px;
		border: 1px solid var(--border);
		border-radius: 999px;
		background: var(--panel-raised);
		font-size: 0.85rem;
		white-space: nowrap;
	}
	.empty-state {
		padding: 18px;
		border-radius: 10px;
		background: var(--panel-raised);
		color: var(--muted);
	}
	.next-page {
		display: inline-block;
		margin-block-start: 16px;
	}
	@media (max-width: 900px) {
		.filters,
		.historical-form {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 640px) {
		.page-heading,
		.section-heading {
			flex-direction: column;
		}
		.filters,
		.historical-form {
			grid-template-columns: 1fr;
		}
		.historical-subjects {
			grid-column: auto;
		}
		table {
			min-width: 680px;
		}
	}
</style>
