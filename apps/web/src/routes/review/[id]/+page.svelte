<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import StoredCloseChart from '$lib/insights/StoredCloseChart.svelte';
	import type { PageProps } from './$types';
	let { data, form }: PageProps = $props();
	const item = $derived(data.observation);
</script>

<svelte:head><title>{item.name}の振り返り · Trendivis</title></svelte:head>
<div class="review-detail">
	<header class="research-page-header">
		<div>
			<a href={resolve('/review')}>振り返り一覧</a>
			<h1>{item.name} <small>{item.symbol}</small></h1>
			<p>{item.market === 'JP' ? '日本' : '米国'} · {item.anchorSession} 時点の観察</p>
		</div>
	</header>
	{#if data.saved}<p role="status">
			観察を保存しました。次の判定日は {item.results[0]?.dueSession} です。
		</p>{/if}
	{#if form?.message}<p role="alert">{form.message}</p>{/if}
	<section class="panel panel-body" aria-labelledby="question">
		<h2 id="question" class="research-section-title">確かめたかったこと</h2>
		<p>{item.question}</p>
		<a href={resolve(item.evidenceUrl)}>当時の根拠とチャートを開く</a>
	</section>
	<section class="panel panel-body" aria-labelledby="results">
		<h2 id="results" class="research-section-title">期限ごとの結果</h2>
		{#each item.results as result (result.id)}
			<article>
				<h3>{result.horizon}取引日後 · {result.dueSession}</h3>
				{#if result.state === 'scheduled'}
					<p>期限日の確定価格を待っています。</p>
				{:else}
					<p>
						{result.answer ?? '問いの判定はできませんでした。'}
						{#if result.returnPct !== null}
							· 終値 {result.returnPct.toFixed(2)}%{/if}
						{#if result.benchmarkPct !== null}
							· 指数 {result.benchmarkPct.toFixed(2)}%{/if}
						{#if result.returnPct !== null && result.benchmarkPct !== null}
							· 差 {(result.returnPct - result.benchmarkPct).toFixed(2)}ポイント{/if}
					</p>
					{#if result.reason}<p>{result.reason}</p>{/if}
					<p>
						確認できた{result.validDays}日中{result.matchingDays ?? 0}日が問いの条件に該当
						{#if result.validDays < result.horizon}
							· {result.horizon - result.validDays}日分は不明{/if}
					</p>
					{#if result.proof.length}
						<details>
							<summary>その後の値動きを見る</summary>
							<StoredCloseChart
								points={result.proof.map(({ date, close }) => ({ session: date, close }))}
								focusSession={item.anchorSession}
								currency={item.market === 'JP' ? 'JPY' : 'USD'}
								locale={data.locale}
								label="観察開始から期限までの確定終値"
							/>
							<table aria-label="観察の確定終値と条件">
								<thead
									><tr
										><th scope="col">取引日</th><th scope="col">終値</th><th scope="col">条件</th
										></tr
									></thead
								>
								<tbody
									>{#each result.proof as bar (bar.date)}<tr>
											<th scope="row">{bar.date}</th><td>{bar.close ?? '不足'}</td>
											<td
												>{bar.date === item.anchorSession
													? '開始日'
													: bar.answer === null
														? '判定不能'
														: bar.answer
															? '成立'
															: '不成立'}</td
											>
										</tr>{/each}</tbody
								>
							</table>
						</details>
					{/if}
					{#if !result.reviewed}
						<form method="POST" action="?/review" use:enhance>
							<input type="hidden" name="resultId" value={result.id} />
							<input type="hidden" name="version" value={result.version} />
							<button class="button">この期限を確認済みにする</button>
						</form>
					{/if}
				{/if}
			</article>
		{/each}
		{#if data.demo && item.results.some((result) => result.state === 'scheduled')}
			<form method="POST" action="?/fixtureMature" use:enhance>
				<button class="button">合成データで期限後を試す</button>
			</form>
		{/if}
	</section>
	<section class="panel panel-body">
		<h2 class="research-section-title">振り返りメモ</h2>
		{#if item.status === 'archived'}
			<p>観察は終了しました。</p>
			<p>{item.note ?? ''}</p>
		{:else}
			<form class="research-filter-controls" method="POST" action="?/change" use:enhance>
				<input type="hidden" name="version" value={item.version} />
				<label for="review-note">本人用メモ</label>
				<textarea id="review-note" name="note" maxlength="1000" value={item.note ?? ''}></textarea>
				<div>
					<button class="button" name="operation" value="note">メモを保存</button>
					<button class="button" name="operation" value="archive">観察を終了</button>
				</div>
			</form>
		{/if}
	</section>
</div>

<style>
	.review-detail {
		max-width: var(--page-max-width, 1490px);
		margin: 0 auto;
	}
	header h1 {
		margin: 0.6rem 0 0.25rem;
	}
	header p,
	article p,
	small {
		color: var(--muted);
	}
	section {
		margin-block-end: var(--page-section-gap);
	}
	article {
		padding: 0.4rem 0;
	}
	article + article {
		margin-top: 14px;
		padding-top: 14px;
		border-top: 1px solid var(--border);
	}
	a {
		color: var(--brand);
	}
	form {
		display: grid;
		justify-items: start;
		gap: 8px;
		margin-top: 8px;
	}
	textarea {
		width: 100%;
		min-height: 80px;
	}
	details {
		margin: 0.5rem 0;
	}
	table {
		margin-top: 12px;
		text-align: left;
	}
	td,
	th {
		padding: 4px 12px 4px 0;
	}
</style>
