<script lang="ts">
	import { resolve } from '$app/paths';
	import ComparisonChart from '$lib/insights/ComparisonChart.svelte';
	import AiAnalysisPanel from '$lib/insights/AiAnalysisPanel.svelte';
	import { formatChange, formatPercent } from '$lib/insights/types.ts';
	import type { PageProps } from './$types';
	let { data }: PageProps = $props();
	const series = $derived(
		data.items.map((item) => ({ label: item.name + ' (' + item.code + ')', points: item.points }))
	);
	const oneMarket = $derived(
		data.items.length >= 2 && new Set(data.items.map((item) => item.market)).size === 1
	);
	const comparisonMarket = $derived(data.items[0]?.market);
	const subjectLabels = $derived(
		Object.fromEntries(data.items.map((item) => [item.id, `${item.name}（${item.code}）`]))
	);
</script>

<svelte:head><title>銘柄比較 · Trendivis</title></svelte:head>
<header class="research-page-header">
	<div>
		<h1>銘柄比較</h1>
		<p>同じ期間・基準日の値動きと指標を見比べます。</p>
	</div>
</header>
<form
	method="get"
	action={resolve('/compare')}
	class="compare-form panel panel-body research-filter-controls"
>
	<label
		>銘柄コード・ティッカー
		<input
			name="symbols"
			value={data.symbols.join(', ')}
			maxlength="200"
			placeholder="例 7203, AAPL"
		/>
	</label>
	<label
		>期間 <select name="period" value={data.period}
			><option value="3m">3か月</option><option value="1y">1年</option></select
		></label
	>
	<button class="button primary">比較する</button>
</form>
<p class="muted">
	カンマ区切りで4銘柄まで。コードが重複する場合は JP: または US: を付けて指定できます。
</p>
{#if data.missing.length}<p class="workspace-notice" role="status">
		保存価格を確認できなかった銘柄 {data.missing.join('、')}
	</p>{/if}
{#if data.items.length > 1 && series[0]?.points.length}
	<section class="comparison-panel panel panel-body" aria-label="比較対象">
		<h2 class="research-section-title">期間中の値動き比較</h2>
		<div class="comparison-context">
			<div>
				<p class="context-label">比較する銘柄</p>
				<ul class="subjects">
					{#each data.items as item (item.id)}
						<li>
							<a href={resolve(`/companies/${encodeURIComponent(item.id)}?market=${item.market}`)}>
								<strong>{item.name}</strong><span>{item.code}</span>
							</a>
						</li>
					{/each}
				</ul>
			</div>
			<div class="period-summary">
				<p class="context-label">共通の比較期間</p>
				<p><strong>{data.from} 〜 {data.to}</strong></p>
				<p class="muted">指定した期間 {data.period === '1y' ? '1年' : '3か月'}</p>
			</div>
		</div>
		<p class="normalization-note">
			比較期間の初日は、各銘柄の終値を100にそろえます。たとえば105は、その銘柄が初日から5％上がった状態です。終値は各市場の現地通貨を使います。
		</p>
		<ComparisonChart {series} />
		<div class="table-wrap">
			<table class="table">
				<thead
					><tr
						><th scope="col">銘柄</th><th scope="col">期間騰落率</th><th scope="col"
							>20日移動平均との差</th
						><th scope="col">RSI（14日）</th><th scope="col">値動きの大きさ（20日・年率）</th></tr
					></thead
				>
				<tbody
					>{#each data.items as row (row.id)}<tr>
							<th scope="row"
								><a href={resolve(`/companies/${encodeURIComponent(row.id)}?market=${row.market}`)}
									>{row.name}（{row.code}）</a
								><small class="observed">集計時刻 {row.cutoff}</small></th
							>
							<td>{formatChange(row.change)}</td><td>{formatChange(row.trend)}</td><td
								>{row.rsi?.toFixed(1) ?? '—'}</td
							><td>{row.volatility === null ? '日足不足' : formatPercent(row.volatility)}</td>
						</tr>{/each}</tbody
				>
			</table>
		</div>
		<p class="muted">
			{data.researchMode === 'demo'
				? '検証データを表示しています。'
				: '日足の提供元は日本株がJ-Quants、米国株がEODHDです。'} 指標は共通の終了日時点です。
		</p>
		{#if data.researchMode === 'private' && oneMarket && comparisonMarket}
			{#key `${comparisonMarket}:${data.items.map((item) => item.id).join(',')}`}
				<AiAnalysisPanel
					kind="comparison"
					market={comparisonMarket}
					subjects={data.items.map((item) => item.id)}
					{subjectLabels}
					description="上に表示した銘柄が対象です。最新の確定取引日をそろえ、各銘柄の直近の騰落率、自身の移動平均からの差、RSI、値動きの幅などを見比べます。チャートの期間を切り替えても、AIはこの基準日で指標を確認します。"
					title="同じ市場の銘柄をAIで比較"
				/>
			{/key}
		{/if}
	</section>
{:else if data.symbols.length}
	<p class="workspace-notice" role="status">
		共通の取引日に終値がある銘柄を2つ以上指定してください。
	</p>
{/if}

<style>
	.muted {
		color: var(--muted);
	}
	.observed {
		display: block;
		color: var(--muted);
		font-weight: normal;
	}
	.compare-form {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
		align-items: end;
		margin-block-end: 8px;
	}
	label {
		display: grid;
		gap: 5px;
	}
	.comparison-panel {
		margin-block-start: var(--page-section-gap);
	}
	.comparison-context {
		display: grid;
		grid-template-columns: minmax(0, 1.5fr) minmax(180px, 0.7fr);
		gap: 16px;
		align-items: start;
		padding: 14px 16px;
		margin: 14px 0 10px;
		border: 1px solid var(--border);
		border-radius: var(--control-radius);
		background: var(--panel-raised);
	}
	.context-label {
		margin: 0 0 8px;
		color: var(--muted);
		font-size: 0.82rem;
	}
	.subjects {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		padding: 0;
		margin: 0;
		list-style: none;
	}
	.subjects a {
		display: inline-flex;
		align-items: baseline;
		gap: 7px;
		padding: 7px 10px;
		border: 1px solid var(--border);
		border-radius: 999px;
		color: var(--text);
		text-decoration: none;
		background: var(--surface);
	}
	.subjects a:hover {
		border-color: var(--brand);
	}
	.subjects span {
		color: var(--muted);
		font-size: 0.82rem;
	}
	.period-summary p {
		margin: 0;
	}
	.period-summary .muted {
		margin-top: 4px;
		font-size: 0.88rem;
	}
	.normalization-note {
		padding: 10px 12px;
		border-left: 3px solid var(--brand);
		border-radius: var(--control-radius);
		background: var(--panel-raised);
	}
	@media (max-width: 640px) {
		.compare-form label:first-child {
			flex: 1 1 100%;
		}
		.compare-form .button {
			width: 100%;
		}
		.comparison-context {
			grid-template-columns: 1fr;
			gap: 14px;
		}
	}
</style>
