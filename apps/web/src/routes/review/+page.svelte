<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const options = [
		{ key: 'results', label: '結果が出た' },
		{ key: 'tracking', label: '追跡中' },
		{ key: 'all', label: 'すべて' },
		{ key: 'models', label: 'モデル比較' },
		{ key: 'digest', label: '日次まとめ' }
	];
	const percent = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`);
</script>

<svelte:head><title>振り返り · Trendivis</title></svelte:head>
<div class="review-index">
	<header class="research-page-header">
		<div>
			<h1>振り返り</h1>
			<p>問いの結果を確認し、次の観察に活かします。</p>
		</div>
		<div class="research-page-actions">
			<a class="button" href={resolve('/today')}>今日の変化を見る</a>
		</div>
	</header>
	<nav class="segment" aria-label="振り返りの表示">
		{#each options as option (option.key)}
			<a
				href={resolve(`/review?tab=${option.key}`)}
				aria-current={data.tab === option.key ? 'page' : undefined}>{option.label}</a
			>
		{/each}
	</nav>
	{#if form?.message}<p role="alert">{form.message}</p>{/if}
	{#if data.tab === 'digest'}
		<section class="panel panel-body digest-panel">
			<h2 class="research-section-title">日次まとめのプレビュー</h2>
			<p>毎朝のまとめに含められる項目です。外部配信は無効です。</p>
			<ul class="digest-list">
				{#each data.digest ?? [] as row (row.topic)}<li>
						<a
							href={resolve(
								row.topic === 'brief'
									? '/today'
									: row.topic === 'saved'
										? '/saved?tab=unread'
										: '/review?tab=results'
							)}>{row.text}</a
						>
					</li>
				{:else}<li>朝刊や未確認の項目はありません。</li>{/each}
			</ul>
		</section>
	{:else if data.tab === 'models'}
		{#if data.experiment}
			{@const model = data.experiment}
			<section class="panel panel-body model-panel">
				<h2 class="research-section-title">合成データのモデル比較</h2>
				<p>固定した入力とモック応答を使った採点例です。送信と課金は発生しません。</p>
				<nav aria-label="比較の期限">
					{#each [1, 5, 20] as horizon (horizon)}<a
							href={resolve(`/review?tab=models&horizon=${horizon}`)}
							aria-current={model.horizon === horizon ? 'page' : undefined}>{horizon}取引日</a
						>{/each}
				</nav>
				<p>
					共通標本 {model.commonCount}件 · 起点 {model.distinctOrigins}取引日
					{#if !model.rankable}
						· 集計中（順位には共通30件かつ10取引日が必要）{/if}
				</p>
				<div class="table-overflow">
					<table>
						<caption>モデル別採点</caption>
						<thead
							><tr
								><th scope="col">モデル</th><th scope="col">有効回答</th><th scope="col"
									>失敗・棄権</th
								><th scope="col">単独正答率</th><th scope="col">共通正答率</th><th scope="col"
									>Brier</th
								></tr
							></thead
						>
						<tbody
							>{#each model.metrics as row (row.model)}
								<tr
									><th scope="row">{row.model}</th><td>{row.valid}/{row.planned}</td><td
										>{row.failed}・{row.abstained}</td
									>
									<td>{row.correct}/{row.valid} · {percent(row.accuracy)}</td>
									<td>{row.commonCorrect}/{model.commonCount} · {percent(row.commonAccuracy)}</td>
									<td>{row.brier?.toFixed(3) ?? '—'}</td></tr
								>
							{/each}</tbody
						>
					</table>
				</div>
				<p>
					共通標本で横ばい固定 {model.baselines.find((item) => item.direction === 'flat')
						?.correct ?? 0}/{model.commonCount}件
				</p>
				<p>
					全期限で {model.attempts} 試行 · 費用 {model.knownCost} USD · 未確定 {model.unknownCostCount}
					件
				</p>
			</section>
		{:else}
			<section class="panel panel-body">
				<h2 class="research-section-title">モデル比較</h2>
				<p>実験は無効です。合成データ環境で比較の集計を試せます。</p>
			</section>
		{/if}
	{:else}
		<form
			class="filters panel panel-body research-filter-controls"
			method="GET"
			action={resolve('/review')}
		>
			<input type="hidden" name="tab" value={data.tab} />
			<label
				>市場 <select name="market" value={data.market ?? ''}>
					<option value="">すべて</option><option value="JP">日本</option><option value="US"
						>米国</option
					>
				</select></label
			>
			<label
				>期限 <select name="horizon" value={data.horizon || ''}>
					<option value="">すべて</option><option value="1">1取引日</option><option value="5"
						>5取引日</option
					><option value="20">20取引日</option>
				</select></label
			>
			<button class="button">絞り込む</button>
		</form>
		<ol>
			{#each data.items as item (item.result_id)}
				<li class="panel">
					<a href={resolve('/review/[id]', { id: item.id })}
						><strong>{item.name}</strong> · {item.question_text}</a
					>
					<p>
						{item.market === 'JP' ? '日本' : '米国'} · {item.anchor_session} から {item.horizon}取引日後
						({item.due_session})
					</p>
					{#if item.result_state === 'scheduled'}<p>追跡中</p>
					{:else}
						<p>
							{item.answer === null
								? '判定できませんでした'
								: item.answer === 'true'
									? 'はい'
									: 'いいえ'}
							{#if item.return_pct !== null}
								· 銘柄 {item.return_pct.toFixed(2)}%{/if}
							{#if item.benchmark_pct !== null}
								· 指数 {item.benchmark_pct.toFixed(2)}%{/if}
						</p>
						{#if !item.reviewed_at}<form method="POST" action="?/review" use:enhance>
								<input type="hidden" name="resultId" value={item.result_id} />
								<input type="hidden" name="version" value={item.result_version} />
								<button class="button">確認済みにする</button>
							</form>{/if}
					{/if}
				</li>
			{:else}
				<li class="panel">この条件の観察はありません。</li>
			{/each}
		</ol>
		<a href={resolve('/analyses')}>AI分析履歴</a>
	{/if}
</div>

<style>
	.review-index {
		max-width: var(--page-max-width, 1490px);
		margin: 0 auto;
	}
	.filters {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px;
	}
	.review-index > nav,
	.filters {
		margin-bottom: var(--page-section-gap);
	}
	ol {
		padding: 0;
		list-style: none;
	}
	.digest-list {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.digest-panel,
	.model-panel {
		display: grid;
		gap: 12px;
	}
	.digest-list li + li {
		margin-top: 10px;
		padding-top: 10px;
		border-top: 1px solid var(--border);
	}
	ol > li {
		padding: var(--panel-padding, 20px);
		margin-bottom: 10px;
	}
	li p {
		margin: 6px 0;
	}
	a:not(.button, .segment a) {
		color: var(--brand);
	}
	.table-overflow {
		overflow-x: auto;
	}
	table {
		border-collapse: collapse;
		text-align: left;
		min-width: 580px;
	}
	td,
	th {
		padding: 0.5rem;
		border-bottom: 1px solid var(--border);
	}
	@media (max-width: 520px) {
		.review-index > header .research-page-actions {
			width: 100%;
		}
		.review-index > header .button {
			width: 100%;
		}
	}
</style>
