<script lang="ts">
	import { resolve } from '$app/paths';
	import { formatChange } from '$lib/insights/types.ts';
	import { explainMarketBreadth } from '$lib/insights/learning-explanations.ts';
	import StoredCloseChart from '$lib/insights/StoredCloseChart.svelte';
	import MarketHorizontalBar from '$lib/insights/MarketHorizontalBar.svelte';
	import AiAnalysisPanel from '$lib/insights/AiAnalysisPanel.svelte';
	import type { PageProps } from './$types';
	let { data }: PageProps = $props();
	const market = $derived(data.market === 'US' ? ('US' as const) : ('JP' as const));
	const coverage = $derived(data.report.coverage);
	const explanation = $derived(explainMarketBreadth(coverage));
	const sectors = $derived([
		...new Map([...data.report.top, ...data.report.bottom].map((row) => [row.code, row])).values()
	]);
	const sectorScale = $derived(Math.max(0.0001, ...sectors.map(({ median }) => Math.abs(median))));
	let selectedSector = $state<string | null>(null);
	const selectedSectorName = $derived(
		sectors.find((row) => row.code === selectedSector)?.name ?? null
	);
	const indexSubject = $derived(market === 'JP' ? 'TOPIX' : 'SP500');
</script>

<svelte:head><title>マーケット · Trendivis</title></svelte:head>

<header>
	<h1>マーケット</h1>
	<p>どのくらいの銘柄が値上がりし、どの業種で動きが大きかったかを確認できます。</p>
	<nav aria-label="市場を選ぶ">
		<a
			class="button"
			href={resolve('/markets?market=JP')}
			aria-current={data.market === 'JP' ? 'page' : undefined}>日本</a
		>
		<a
			class="button"
			href={resolve('/markets?market=US')}
			aria-current={data.market === 'US' ? 'page' : undefined}>米国</a
		>
	</nav>
</header>
{#if data.report.status === 'ready'}
	<p class="source">
		取引日 {data.report.session}（{data.report.timeZone}） · 取得時点 {data.report.cutoff} · {data.market ===
		'JP'
			? 'J-Quants'
			: 'EODHD'}
	</p>
	{#if data.report.sessionState === 'delayed' || data.report.sessionState === 'waiting'}
		<p>次の確定データを待っています。最後に保存した取引日を表示しています。</p>
	{/if}
	<section aria-labelledby="breadth">
		<h2 id="breadth">値上がり・値下がりの広がり</h2>
		<p>
			{data.report.scope === 'imported'
				? '取り込み済み銘柄'
				: data.market === 'JP'
					? '東証の対象普通株'
					: 'NYSE・Nasdaqの対象普通株'}
			{coverage.target.toLocaleString()}銘柄のうち、前営業日と比較できた{coverage.comparable.toLocaleString()}銘柄を集計。
		</p>
		{#if coverage.comparable > 0}
			{#if explanation}<p><strong>{explanation.state}</strong></p>{/if}
			<p>
				上昇 {coverage.rising.toLocaleString()} ｜ 横ばい {coverage.flat.toLocaleString()} ｜ 下落 {coverage.falling.toLocaleString()}
			</p>
			<MarketHorizontalBar
				mode="breadth"
				limit={coverage.comparable}
				theme={data.researchTheme}
				values={[
					{ value: coverage.rising, tone: 'up' },
					{ value: coverage.flat, tone: 'flat' },
					{ value: coverage.falling, tone: 'down' }
				]}
			/>
			{#if explanation}<details>
					<summary>この数字の読み方</summary>
					<p>{explanation.meaning}</p>
					<p>{explanation.caveat}</p>
				</details>{/if}
		{/if}
	</section>
	{#if data.index.filter(({ close }) => close !== null).length > 1}
		<section aria-labelledby="index">
			<h2 id="index">{data.indexName}の推移</h2>
			{#if data.ytd !== null}<p>前年の最終取引日の終値から {formatChange(data.ytd)}</p>{/if}
			<p class="source">単位は指数ポイント。保存されている取引日を表示しています。</p>
			<div class="chart">
				<StoredCloseChart
					points={data.index}
					currency="points"
					locale="ja"
					label={data.indexName + ' の終値推移'}
				/>
			</div>
			{#if data.insightsMode === 'private'}<AiAnalysisPanel
					kind="index"
					{market}
					subjects={[indexSubject]}
					title={`${data.indexName} のAI分析`}
				/>{/if}
		</section>
	{:else if data.report.benchmark?.change != null}
		<section aria-labelledby="index">
			<h2 id="index">{data.report.benchmark.name}</h2>
			<p>前日比 {formatChange(data.report.benchmark.change)}</p>
		</section>
	{/if}
	{#if sectors.length}
		<section aria-labelledby="sectors">
			<h2 id="sectors">動きが目立った業種</h2>
			<p>業種ごとに、比較できた銘柄の前日比の中央値を表示します。</p>
			<ul>
				{#each sectors as sector (sector.code)}<li>
						<button
							class="sector-select"
							type="button"
							disabled={data.insightsMode !== 'private'}
							aria-pressed={selectedSector === sector.code}
							onclick={() => (selectedSector = selectedSector === sector.code ? null : sector.code)}
						>
							<span>{sector.name}</span><strong>{formatChange(sector.median)}</strong>
							<MarketHorizontalBar
								mode="change"
								limit={sectorScale}
								theme={data.researchTheme}
								values={[
									{
										value: sector.median,
										tone: sector.median > 0 ? 'up' : sector.median < 0 ? 'down' : 'flat'
									}
								]}
							/>
							<span class="small muted"
								>{sector.comparable.toLocaleString()} 銘柄 · 業種コード {sector.code}</span
							>
						</button>
					</li>{/each}
			</ul>
			{#if selectedSector && selectedSectorName}
				<AiAnalysisPanel
					kind="sector"
					{market}
					subjects={[selectedSector]}
					title={`${selectedSectorName} のAI分析`}
				/>
			{/if}
		</section>
	{/if}
	{#if data.volume}
		<section aria-labelledby="volume">
			<h2 id="volume">取引された株数の変化</h2>
			<p>
				直近5取引日の1日平均は、その前の25取引日より {formatChange(data.volume.change)} でした。
			</p>
			<p>
				両期間を比較できた {data.volume.comparable.toLocaleString()} 銘柄の平均出来高を合計しています。
			</p>
		</section>
	{/if}
	<p><a href={resolve('/learn')}>チャートや値動きの読み方を学ぶ</a></p>
{:else}
	<p role="status">この市場は最初の集計を準備しています。</p>
{/if}

<style>
	header,
	section {
		margin-bottom: 24px;
	}
	h1,
	h2 {
		margin-bottom: 8px;
	}
	p {
		margin-block: 8px;
	}
	nav {
		display: flex;
		gap: 8px;
		margin-top: 14px;
	}
	[aria-current] {
		color: var(--brand);
		border-color: var(--brand);
	}
	section {
		padding: 20px;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 16px;
	}
	.chart {
		height: 300px;
	}
	.source {
		color: var(--muted);
		font-size: 0.875rem;
	}
	ul {
		padding-left: 1.25rem;
	}
	li {
		padding: 4px 0;
	}
	.sector-select {
		display: grid;
		grid-template-columns: 1fr auto;
		align-items: center;
		gap: 4px 14px;
		width: 100%;
		padding: 10px 12px;
		border: 1px solid transparent;
		border-radius: 8px;
		background: transparent;
		color: inherit;
		text-align: start;
		font: inherit;
		cursor: pointer;
	}
	.sector-select:hover,
	.sector-select[aria-pressed='true'] {
		border-color: var(--border);
		background: var(--bg);
	}
	.sector-select .small {
		grid-column: 1 / -1;
		font-size: 0.8rem;
	}
	a:not(.button) {
		text-decoration: underline;
	}
</style>
