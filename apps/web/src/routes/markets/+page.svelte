<script lang="ts">
	import { resolve } from '$app/paths';
	import { formatChange } from '$lib/insights/types.ts';
	import { explainMarketBreadth } from '$lib/insights/learning-explanations.ts';
	import MarketTabs from '$lib/insights/MarketTabs.svelte';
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
	let selectedSectorByMarket = $state<Record<'JP' | 'US', string | null>>({ JP: null, US: null });
	const selectedSector = $derived(selectedSectorByMarket[market]);
	const selectedSectorName = $derived(
		sectors.find((row) => row.code === selectedSector)?.name ?? null
	);
	const indexSubject = $derived(market === 'JP' ? 'TOPIX' : 'SP500');
	const sessionDate = $derived(
		data.report.session
			? new Intl.DateTimeFormat('ja-JP', {
					timeZone: 'UTC',
					year: 'numeric',
					month: 'long',
					day: 'numeric',
					weekday: 'short'
				}).format(new Date(`${data.report.session}T12:00:00Z`))
			: '—'
	);
	const cutoffTime = $derived(
		data.report.cutoff
			? new Intl.DateTimeFormat('ja-JP', {
					timeZone: data.report.timeZone,
					year: 'numeric',
					month: 'numeric',
					day: 'numeric',
					hour: '2-digit',
					minute: '2-digit',
					timeZoneName: 'short'
				}).format(new Date(data.report.cutoff))
			: null
	);
	function toggleSector(code: string) {
		selectedSectorByMarket[market] = selectedSector === code ? null : code;
	}
</script>

<svelte:head><title>マーケット · Trendivis</title></svelte:head>

<header class="page-heading research-page-header">
	<h1>マーケット</h1>
	<p>どのくらいの銘柄が値上がりし、どの業種で動きが大きかったかを確認できます。</p>
	<MarketTabs value={market} path="/markets" ariaLabel="市場を選ぶ" />
</header>
{#if data.report.status === 'ready'}
	<dl class="data-context" aria-label="データの対象と取得元">
		<div>
			<dt>対象取引日</dt>
			<dd><time datetime={data.report.session}>{sessionDate}</time></dd>
		</div>
		{#if cutoffTime}
			<div>
				<dt>取得時点</dt>
				<dd><time datetime={data.report.cutoff}>{cutoffTime}</time></dd>
			</div>
		{/if}
		<div>
			<dt>データ提供元</dt>
			<dd>{market === 'JP' ? 'J-Quants' : 'EODHD'}</dd>
		</div>
	</dl>
	{#if data.report.sessionState === 'delayed' || data.report.sessionState === 'waiting'}
		<p>次の確定データを待っています。最後に保存した取引日を表示しています。</p>
	{/if}
	{#if data.edition}
		<section aria-labelledby="edition-breadth">
			<h2 id="edition-breadth" class="research-section-title">朝刊で確認した銘柄の動き</h2>
			<p>{data.edition.session} · {data.edition.headline}</p>
			<p>
				上昇 {data.edition.up} · 横ばい {data.edition.flat} · 下落 {data.edition.down}
				· 比較可能 {data.edition.compared}/{data.edition.total}銘柄 · 不足 {data.edition.total -
					data.edition.compared}銘柄
			</p>
			{#if data.edition.breadthDifference != null}
				<p>
					3取引日そろった同じ{data.edition
						.commonCompared}銘柄で、上昇比率は前取引日から{data.edition.breadthDifference.toFixed(
						1
					)}ポイント変化しました。
				</p>
			{/if}
			{#if data.edition.industries?.length}
				<details>
					<summary>業種別の騰落率中央値</summary>
					<ul>
						{#each data.edition.industries as industry (industry.code)}
							<li>
								<a
									href={resolve(
										`/discover?market=${market}&sector=${encodeURIComponent(industry.code)}&snapshot${market}=${encodeURIComponent(data.edition.snapshotId)}`
									)}>{industry.name}</a
								>
								{industry.median.toFixed(2)}% · 全対象中央値との差 {industry.difference.toFixed(
									2
								)}ポイント · {industry.compared}/{industry.total}銘柄
							</li>
						{/each}
					</ul>
				</details>
			{/if}
		</section>
	{/if}
	<section aria-labelledby="breadth">
		<h2 id="breadth" class="research-section-title">値上がり・値下がりの広がり</h2>
		<p class="coverage-description">
			{data.report.scope === 'imported'
				? '取り込み済み銘柄'
				: data.market === 'JP'
					? '東証の対象普通株'
					: 'NYSE・Nasdaqの対象普通株'}
			{coverage.target.toLocaleString()}銘柄のうち、前営業日と比較できた{coverage.comparable.toLocaleString()}銘柄を集計。
		</p>
		{#if coverage.comparable > 0}
			{#if explanation}<p><strong>{explanation.state}</strong></p>{/if}
			<dl class="breadth-counts" aria-label="値上がり・横ばい・値下がりの銘柄数">
				<div>
					<dt>上昇</dt>
					<dd>{coverage.rising.toLocaleString()}</dd>
				</div>
				<div>
					<dt>横ばい</dt>
					<dd>{coverage.flat.toLocaleString()}</dd>
				</div>
				<div>
					<dt>下落</dt>
					<dd>{coverage.falling.toLocaleString()}</dd>
				</div>
			</dl>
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
			{#if data.insightsMode === 'private'}<div class="analysis-panel">
					<AiAnalysisPanel
						kind="index"
						{market}
						subjects={[indexSubject]}
						title={`${data.indexName} のAI分析`}
					/>
				</div>{/if}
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
							onclick={() => toggleSector(sector.code)}
						>
							<span>{sector.name}</span><strong>{formatChange(sector.median)}</strong>
							<span class="sector-chart"
								><MarketHorizontalBar
									mode="change"
									limit={sectorScale}
									theme={data.researchTheme}
									values={[
										{
											value: sector.median,
											tone: sector.median > 0 ? 'up' : sector.median < 0 ? 'down' : 'flat'
										}
									]}
								/></span
							>
							<span class="small muted">{sector.comparable.toLocaleString()} 銘柄で比較</span>
						</button>
					</li>{/each}
			</ul>
			{#if selectedSector && selectedSectorName}
				<div class="analysis-panel">
					<AiAnalysisPanel
						kind="sector"
						{market}
						subjects={[selectedSector]}
						title={`${selectedSectorName} のAI分析`}
					/>
				</div>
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
	.page-heading {
		display: grid;
		justify-items: start;
		gap: 10px;
		margin-bottom: 24px;
		min-width: 0;
	}
	h1,
	h2 {
		margin-bottom: 8px;
	}
	p {
		margin-block: 8px;
	}
	section {
		margin-bottom: 24px;
		min-width: 0;
		padding: 20px;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 16px;
	}
	.page-heading > p,
	.coverage-description {
		max-width: 100%;
	}
	.chart {
		width: 100%;
		min-width: 0;
	}
	.data-context {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 24px;
		margin: 0 0 24px;
		padding: 12px 16px;
		border-left: 2px solid var(--brand);
		background: var(--surface);
	}
	.data-context div {
		display: grid;
		gap: 2px;
		min-width: 0;
	}
	.data-context dt,
	.source {
		color: var(--muted);
		font-size: 0.82rem;
	}
	.data-context dd {
		margin: 0;
		font-size: 0.92rem;
		font-variant-numeric: tabular-nums;
	}
	.coverage-description {
		max-width: 70ch;
	}
	.breadth-counts {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px;
		margin: 12px 0;
	}
	.breadth-counts div {
		display: grid;
		gap: 2px;
	}
	.breadth-counts dt {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.breadth-counts dd {
		margin: 0;
		font-size: 1.15rem;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}
	ul {
		padding: 0;
		margin: 16px 0 0;
		list-style: none;
	}
	li {
		padding: 4px 0;
	}
	.sector-select {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(72px, auto);
		align-items: center;
		gap: 4px 16px;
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
	.sector-select > span:first-child {
		min-width: 0;
		font-weight: 650;
	}
	.sector-select strong {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.sector-chart {
		display: block;
		grid-column: 1 / -1;
		width: 100%;
		min-width: 0;
	}
	.analysis-panel {
		margin-top: 24px;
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
	.sector-select:focus-visible {
		outline: 3px solid var(--focus-ring, var(--brand));
		outline-offset: 2px;
	}
	@media (max-width: 520px) {
		.page-heading {
			gap: 8px;
		}
		section {
			padding: 16px;
			border-radius: 12px;
		}
		.data-context {
			gap: 10px 16px;
			padding: 10px 12px;
		}
		.sector-select {
			grid-template-columns: minmax(0, 1fr) minmax(68px, auto);
			gap: 4px 10px;
			padding-inline: 8px;
		}
	}
	a:not(.button) {
		text-decoration: underline;
	}
</style>
