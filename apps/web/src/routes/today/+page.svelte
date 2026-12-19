<script lang="ts">
	import { page } from '$app/state';
	/* eslint-disable svelte/no-navigation-without-resolve -- Internal route paths are resolved before appending query parameters. */
	import { enhance } from '$app/forms';
	import { invalidate } from '$app/navigation';
	import { asset, resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import MarketTabs from '$lib/insights/MarketTabs.svelte';
	import RenewalBrief from '$lib/insights/RenewalBrief.svelte';
	import CompanyLogo from '$lib/insights/CompanyLogo.svelte';
	import AiAnalysisPanel from '$lib/insights/AiAnalysisPanel.svelte';
	import MarketHorizontalBar from '$lib/insights/MarketHorizontalBar.svelte';
	import StoredCloseChart from '$lib/insights/StoredCloseChart.svelte';
	import {
		formatChange,
		formatCurrency,
		marketVenueLabel,
		goalNames,
		type InsightsMarketChoice
	} from '$lib/insights/types.ts';
	import type { InsightsGoal, InsightsMarket } from '@trendivis/contracts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	type MarketReport = PageProps['data']['markets'][number];
	const reports = $derived(data.markets);
	const focus = $derived(data.focus);
	const sectors = $derived(
		reports
			.flatMap((report) =>
				[...report.top, ...report.bottom].map((sector) => ({
					...sector,
					market: report.market
				}))
			)
			.sort((left, right) => right.median - left.median)
	);
	const maximumMove = $derived(Math.max(0.001, ...sectors.map(({ median }) => Math.abs(median))));
	const market = $derived<InsightsMarketChoice>(
		data.market === 'JP' || data.market === 'US' ? data.market : 'ALL'
	);
	const mode = $derived(data.mode);
	const signedIn = $derived(data.signedIn);
	const actionStatus = $derived(form);
	const isCollecting = $derived(
		data.usUniverse?.status === 'running' ||
			data.usHistory?.status === 'running' ||
			data.jpHistory?.status === 'running' ||
			(!data.usUniverse && form?.queued === true)
	);
	$effect(() => {
		if (data.renewal && page.url.searchParams.get('detail') !== 'collection') return;
		if (!isCollecting && !data.usLiveEnabled) return;
		const timer = setInterval(
			() => {
				if (document.visibilityState === 'visible') void invalidate('app:market-coverage');
			},
			isCollecting ? 15_000 : 60_000
		);
		return () => clearInterval(timer);
	});
	const goals = [
		{ id: 'B', icon: 'wallet' },
		{ id: 'D', icon: 'coins' },
		{ id: 'G', icon: 'sprout' },
		{ id: 'F', icon: 'shield' },
		{ id: 'V', icon: 'bars' },
		{ id: 'T', icon: 'trend' }
	] as const satisfies { id: InsightsGoal; icon: string }[];
	const exchangeDate = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'UTC',
		month: 'numeric',
		day: 'numeric',
		weekday: 'short'
	});
	const collectionYearDate = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'UTC',
		year: 'numeric',
		month: 'numeric',
		day: 'numeric',
		weekday: 'short'
	});
	const updateDate = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'Asia/Tokyo',
		month: 'long',
		day: 'numeric',
		weekday: 'short'
	});
	const updateTimestamp = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'Asia/Tokyo',
		month: 'numeric',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	});
	const numbers = new Intl.NumberFormat('ja-JP');

	function marketName(country: InsightsMarket) {
		return country === 'JP' ? '日本' : '米国';
	}

	function story(report: MarketReport) {
		if (report.status === 'preparing') return '市場データを準備しています';
		if (report.scope === 'imported') return '取り込んだ銘柄の値動き';
		if (report.breadth === 'insufficient') return '集計に必要なデータが不足しています';
		if (report.breadth === 'flat') return '横ばいの銘柄が半数以上でした';
		if (report.risingRatio === null) return '騰落を集計しています';
		if ((report.benchmark?.change ?? 0) < 0 && report.risingRatio > 0.5)
			return '指数は下落、銘柄の過半数が上昇';
		return `${Math.round(report.risingRatio * 100)}%の銘柄が値上がりしました`;
	}

	function timeLabel(report: MarketReport) {
		switch (report.sessionState) {
			case 'trading':
				return '取引中 · 直近の完成済み日足';
			case 'waiting':
				return '更新待ち';
			case 'closed':
				return '休場・取引時間外';
			case 'delayed':
				return report.expectedSession
					? `${exchangeDate.format(Date.parse(report.expectedSession))} の更新待ち`
					: '更新遅延';
			default:
				return null;
		}
	}

	function discoverUrl(params: Record<string, string>) {
		return `${resolve('/discover')}?${new URLSearchParams(params)}`;
	}

	function companyUrl(item: PageProps['data']['focus'][number]) {
		const target = resolve('/companies/[id]', { id: item.company.id });
		const options = new URLSearchParams({
			market: item.market,
			snapshotId: item.snapshotId,
			returnTo: `/today?market=${market}`
		});
		for (const goal of item.goals) options.append('goals', goal);
		if (item.budgetYen !== undefined) options.set('budgetYen', String(item.budgetYen));
		if (item.budgetUsd !== undefined) options.set('budgetUsd', String(item.budgetUsd));
		return `${target}?${options}`;
	}

	function hasSparkline(points: PageProps['data']['focus'][number]['company']['chart']) {
		return points.filter(({ close }) => close !== null && Number.isFinite(close)).length >= 2;
	}
</script>

<svelte:head><title>マーケット概況 · Trendivis</title></svelte:head>

{#snippet flag(country: InsightsMarket)}
	<span class={['flag', country === 'US' && 'flag-us']} aria-hidden="true"><i></i></span>
{/snippet}

{#snippet collectionDate(session: string)}
	<time datetime={session}>{exchangeDate.format(Date.parse(session))}</time>
{/snippet}

{#snippet fullCollectionDate(session: string)}
	<time datetime={session}>{collectionYearDate.format(Date.parse(session))}</time>
{/snippet}

{#snippet collectionTime(at: number)}
	<time datetime={new Date(at).toISOString()}>{updateTimestamp.format(at)}</time>
{/snippet}

<div class="today-page">
	<header class="today-heading research-page-header">
		<div class="title">
			<h1>{data.renewal ? '今日のマーケット' : 'マーケット概況'}</h1>
			{#if data.updatedAt && !data.renewal}
				<time datetime={data.updatedAt}
					><Icon name="calendar" size={16} /> {updateDate.format(Date.parse(data.updatedAt))}</time
				>
			{/if}
		</div>
		<div class="today-toolbar">
			{#if data.updatedAt && data.renewal}
				<time class="today-updated" datetime={data.updatedAt}
					>{updateDate.format(Date.parse(data.updatedAt))} 更新</time
				>
			{/if}
			<MarketTabs value={market} path="/today" />
			<a class="data-status text-link" href="#market-details">データ状況</a>
			{#if !data.renewal}
				<nav class="today-actions" aria-label="銘柄リサーチ">
					<a class="button primary" href={discoverUrl({ market })}
						><Icon name="compass" size={17} />銘柄を探す</a
					>
					<a class="button" href={resolve('/saved')}><Icon name="bookmark" size={17} />気になる</a>
				</nav>
			{/if}
		</div>
	</header>
	{#if data.renewal}
		{#if page.url.searchParams.get('ack')}
			<form method="POST" action={resolve('/saved?/undoChange')}>
				<input type="hidden" name="operation" value={page.url.searchParams.get('ack')} />
				<input type="hidden" name="market" value={market} />
				<input type="hidden" name="from" value="today" />
				<button class="button">直前の確認を取り消す</button>
			</form>
		{/if}
		<RenewalBrief brief={data.renewal} {market} />
	{/if}

	{#if data.renewal}
		<section id="market-details" class="market-details" aria-labelledby="market-details-heading">
			<h2 id="market-details-heading" class="research-section-title">市場の詳しい内訳・取得状況</h2>
			{@render marketDetails()}
		</section>
	{:else}
		<div id="market-details">{@render marketDetails()}</div>
	{/if}
</div>

{#snippet marketDetails()}
	<div class="market-grid">
		{#each reports as report (report.market)}
			{@const country = report.market}
			{@const amount = report.coverage}
			{@const benchmarkChange = report.benchmark?.change ?? null}
			{@const sessionNote = timeLabel(report)}
			<section class="panel market-card" aria-labelledby={`market-${country}`}>
				<div
					class={[
						'market-hero',
						country === 'US' && 'us-hero',
						data.renewal && 'compact-market-hero'
					]}
				>
					<div class="market-headline">
						<div class="market-identity">
							{@render flag(country)}
							<h2 id={`market-${country}`}>{marketName(country)}市場</h2>
							{#if report.session}
								<span class="market-session">取引日 {@render collectionDate(report.session)}</span>
							{/if}
						</div>
						{#if !data.renewal}<p class="market-story">{story(report)}</p>{/if}
						<a href={resolve(country === 'JP' ? '/markets?market=JP' : '/markets?market=US')}
							>{marketName(country)}市場の詳細 →</a
						>
						{#if sessionNote && report.status === 'ready'}<p class="session-note">
								{sessionNote}
							</p>{/if}
					</div>
					{#if !data.renewal}<img
							src={country === 'JP'
								? asset('/research/japan.webp')
								: asset('/research/united-states.webp')}
							alt=""
							width="680"
							height="453"
							decoding="async"
						/>{/if}
				</div>
				{#if report.status === 'preparing'}
					<div class="market-body panel-body market-pending" role="status">
						<strong>この市場の集計版を準備しています</strong>
						<p>準備が整うと、取引日と銘柄数を表示します。</p>
					</div>
				{:else}
					<div class="market-body panel-body">
						<div class="market-benchmark">
							{#if report.scope === 'imported'}
								<div class="market-scope">
									<span>集計範囲</span><strong>取り込み済み銘柄</strong>
								</div>
							{:else}
								<div>
									<span>{report.benchmark?.name ?? (country === 'JP' ? 'TOPIX' : 'S&P 500')}</span>
									<strong
										class:positive={(benchmarkChange ?? 0) > 0}
										class:negative={(benchmarkChange ?? 0) < 0}
									>
										{benchmarkChange === null ? '—' : formatChange(benchmarkChange)}
									</strong>
								</div>
							{/if}
							<p>
								前日比を計算できた銘柄
								<span class="coverage-count"
									>{numbers.format(amount.comparable)} / {numbers.format(amount.target)}</span
								>
							</p>
						</div>
						<p class="coverage-note">
							{#if report.scope === 'imported'}
								全市場ではなく、このアプリに取り込み済みの銘柄を集計しています。
							{:else}
								対象市場全体 · {country === 'JP' ? '東証上場普通株' : 'NYSE・Nasdaq上場普通株'}
							{/if}
							{#if amount.target > amount.comparable}
								{numbers.format(amount.target - amount.comparable)} 銘柄は当日か前営業日の終値が比較に使えませんでした。
							{/if}
						</p>
						{#if amount.comparable > 0}
							<MarketHorizontalBar
								mode="breadth"
								limit={amount.comparable}
								theme={data.researchTheme}
								values={[
									{ value: amount.rising, tone: 'up' },
									{ value: amount.flat, tone: 'flat' },
									{ value: amount.falling, tone: 'down' }
								]}
							/>
							<dl class="breadth-legend">
								<div>
									<dt><i class="up"></i>上昇</dt>
									<dd>{numbers.format(amount.rising)}</dd>
								</div>
								<div>
									<dt><i class="flat"></i>横ばい</dt>
									<dd>{numbers.format(amount.flat)}</dd>
								</div>
								<div>
									<dt><i class="down"></i>下落</dt>
									<dd>{numbers.format(amount.falling)}</dd>
								</div>
							</dl>
						{/if}
					</div>
				{/if}
			</section>
		{/each}
	</div>

	<div class="market-caption">
		{#if data.updatedAt}
			<p>
				<Icon name="clock" size={15} /> <span>集計基準（日本時間）</span>
				{#each reports as report (report.market)}
					{#if report.cutoff}<time datetime={report.cutoff}
							>{marketName(report.market)} {updateTimestamp.format(Date.parse(report.cutoff))}</time
						>{/if}
				{/each}
			</p>
		{/if}
		<details class="market-method">
			<summary>集計の見方</summary>
			<p>
				上昇・横ばい・下落は、前の取引日と終値を比較できた銘柄数です。指数は前日比を表示します。
			</p>
		</details>
	</div>
	{#if mode === 'private' && signedIn}
		<section class="owner-data panel" aria-labelledby="collection-status-heading">
			<header class="panel-head">
				<h2 id="collection-status-heading">運用情報・収集状況</h2>
			</header>
			<div class="panel-body">
				<section class="collection-progress" aria-labelledby="collection-heading">
					<h3 id="collection-heading">日足データの取得状況</h3>
					{#each reports as { market: country } (country)}
						{@const history = country === 'JP' ? data.jpHistory : data.usHistory}
						{@const daily = country === 'JP' ? data.jpDaily : data.usDaily}
						{@const us = country === 'US' ? data.usUniverse : null}
						<div>
							<strong id={`collection-${country}`}>{marketName(country)}株</strong>
							{#if daily}
								<strong>{numbers.format(daily.completed)} 取引日</strong>
								<small class="collection-target"
									>最新取引日 {@render fullCollectionDate(daily.to)}</small
								>
								<small class="collection-target"
									>保存済み日足の期間 {@render fullCollectionDate(daily.from)} 〜 {@render fullCollectionDate(
										daily.to
									)}</small
								>
							{:else}
								<small class="collection-target muted">保存済みの日足データはありません。</small>
							{/if}
							{#if history}
								<small class="collection-target"
									>履歴収集計画 {numbers.format(history.completed)} / {numbers.format(
										history.total
									)} 取引日処理済み（{@render fullCollectionDate(history.from)} 〜 {@render fullCollectionDate(
										history.to
									)}）</small
								>
								<progress
									aria-label={`${marketName(country)}株の履歴収集計画の進捗`}
									max={history.total || 1}
									value={history.completed}
								></progress>
								{#if country === 'JP' && history.status === 'paused'}
									<small
										><a class="text-link" href={resolve('/market-data/backfill')}
											>履歴の収集設定を確認</a
										></small
									>
								{/if}
							{/if}
							{#if us}
								<small class="collection-target">
									日次収集 {@render fullCollectionDate(us.session)}（{numbers.format(
										us.completeCount
									)} / {numbers.format(us.expectedCount)} 銘柄処理済み）
								</small>
								<progress
									aria-label="米国株の日次収集の進捗"
									max={us.expectedCount || 1}
									value={us.completeCount}
								></progress>
								{#if us.failedCount}
									<small class="collection-target"
										>要確認 {numbers.format(us.failedCount)} 銘柄</small
									>
								{/if}
							{/if}
						</div>
					{/each}
				</section>
				{#if data.usLiveEnabled && market !== 'JP'}
					<section class="collection-progress" aria-labelledby="us-live-heading">
						<h3 id="us-live-heading">米国株・取引中の遅延株価</h3>
						{#if data.usLive}
							<div>
								<span>取引日 {@render collectionDate(data.usLive.session)}</span>
								<strong>{numbers.format(data.usLive.quoteCount)} 銘柄</strong>
								<small class="collection-target"
									>株価時刻 {@render collectionTime(data.usLive.quoteTimestamp)}（日本時間）</small
								>
								<small class="collection-target"
									>取得時刻 {@render collectionTime(data.usLive.observedAt)}（日本時間）</small
								>
							</div>
							<div>
								<span
									>上昇 {numbers.format(data.usLive.risingCount)} ・ 横ばい {numbers.format(
										data.usLive.flatCount
									)} ・ 下落 {numbers.format(data.usLive.fallingCount)}</span
								>
							</div>
						{:else}
							<p>米国の通常取引時間中に15分おきに取得します。</p>
						{/if}
					</section>
				{/if}
				<details class="owner-publish" open={Boolean(actionStatus)}>
					<summary>所有者向け: 市場データの更新</summary>
					<p>
						定期収集を有効にすると、日本株はJ-Quantsの収集完了後に反映され、米国株はEODHDから取得します。
					</p>
					{#if actionStatus?.published}
						<p class="publish-status positive" role="status">
							{#if actionStatus.isLatest === false}
								{actionStatus.market === 'JP' ? '日本' : '米国'}の集計を過去版として保存しました。
							{:else}
								{actionStatus.market === 'JP' ? '日本' : '米国'}の集計版を公開しました。
							{/if}
						</p>
					{:else if actionStatus?.queued}
						<p class="publish-status positive" role="status">米国株の収集を受け付けました。</p>
					{:else if actionStatus?.alreadyCurrent}
						<p class="publish-status positive" role="status">
							米国株は最新の取引日まで反映済みです。
						</p>
					{:else if actionStatus?.message}
						<p class="publish-status warning" role="alert">{actionStatus.message}</p>
					{/if}
					<div class="publish-forms">
						<form method="POST" action="?/publishJp" use:enhance>
							<label for="jp-session">日本の取引日</label>
							<input id="jp-session" type="date" name="session" required />
							<button class="button" type="submit">日本の版を公開</button>
						</form>
						<form method="POST" action="?/refreshUs" use:enhance>
							{#if data.usBulkEnabled}
								<p>確定日足と株式分割を一括取得し、保存済みの履歴に追加します。</p>
							{:else}
								<p>
									NYSE・Nasdaqの米ドル建て普通株を対象に、EODHDから過去1年分の日足と株式分割を取得します。
								</p>
							{/if}
							<button class="button" type="submit">米国株をAPIで更新</button>
						</form>
					</div>
				</details>
			</div>
		</section>
		<div class="market-ai-panels">
			{#each reports.filter(({ status }) => status === 'ready') as report (report.market)}
				<AiAnalysisPanel
					kind="market"
					market={report.market}
					subjects={[]}
					title={`${marketName(report.market)}市場のAI分析`}
				/>
			{/each}
		</div>
	{/if}

	<div class="secondary-grid" class:with-sectors={sectors.length > 0}>
		{#if sectors.length}
			<section class="panel summary-panel" aria-labelledby="sector-heading">
				<header class="section-header">
					<h2 id="sector-heading">業種の動き</h2>
					<a href={discoverUrl({ market })}>業種から探す <Icon name="arrow" size={16} /></a>
				</header>
				<ul class="sector-list">
					{#each sectors as sector (`${sector.market}:${sector.code}`)}
						<li>
							<a href={discoverUrl({ market: sector.market, sector: sector.code })}>
								<span class="sector-name">{@render flag(sector.market)} {sector.name}</span>
								<MarketHorizontalBar
									mode="change"
									limit={maximumMove}
									theme={data.researchTheme}
									values={[{ value: sector.median, tone: sector.median < 0 ? 'down' : 'up' }]}
								/>
								<strong class:positive={sector.median > 0} class:negative={sector.median < 0}
									>{formatChange(sector.median)}</strong
								>
							</a>
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		<section class="panel summary-panel" aria-labelledby="watch-heading">
			<header class="section-header">
				<h2 id="watch-heading">気になる銘柄</h2>
				<a href={resolve('/saved')}>一覧へ <Icon name="arrow" size={16} /></a>
			</header>
			{#if focus.length}
				<ul class="watch-list">
					{#each focus as item (`${item.market}:${item.company.id}`)}
						<li>
							<a href={companyUrl(item)}>
								<CompanyLogo
									market={item.market}
									ticker={item.company.code}
									name={item.company.name}
									domain={item.company.officialDomain}
									size={36}
								/>
								<span class="watch-name">
									<strong>{item.company.name}</strong>
									<small
										>{marketVenueLabel(item.market, item.company.venue)}{item.company.sectorName
											? ` · ${item.company.sectorName}`
											: ''}</small
									>
								</span>
								{#if hasSparkline(item.company.chart)}
									<StoredCloseChart
										points={item.company.chart}
										currency={item.currency}
										locale={data.locale}
										label={`${item.company.name} 株価`}
										compact
									/>
								{/if}
								{#if item.company.close !== null}<span class="watch-price">
										<strong>{formatCurrency(item.company.close, item.currency)}</strong>
										{#if item.change !== null}<small
												class:positive={(item.change ?? 0) > 0}
												class:negative={(item.change ?? 0) < 0}>{formatChange(item.change)}</small
											>{/if}
									</span>{/if}
							</a>
						</li>
					{/each}
				</ul>
			{:else}
				<div class="watch-empty">
					<Icon name="bookmark" size={25} />
					<p>気になる銘柄を保存すると、ここで値動きを確認できます。</p>
					<a href={resolve('/discover')}>銘柄を探す <Icon name="arrow" size={16} /></a>
				</div>
			{/if}
		</section>
	</div>

	{#await data.availableGoals then availableGoals}
		{#if availableGoals.length}<section class="goal-entry" aria-labelledby="goals-heading">
				<header class="section-header">
					<h2 id="goals-heading">目的から探す</h2>
					<a href={discoverUrl({ market })}>条件を指定 <Icon name="arrow" size={16} /></a>
				</header>
				<div class="goal-links">
					{#each goals.filter(({ id }) => availableGoals.includes(id)) as goal (goal.id)}
						<a href={discoverUrl({ market, goals: goal.id })}>
							<i data-goal={goal.id}><Icon name={goal.icon} size={20} /></i>
							{goal.id === 'B' ? '予算から探す' : goalNames[goal.id]}
						</a>
					{/each}
				</div>
			</section>{/if}
	{/await}
{/snippet}

<style>
	.market-details {
		border-top: 1px solid var(--border);
		padding: 14px 0;
	}
	.market-details > h2 {
		margin: 0 0 16px;
	}
	.today-page {
		display: grid;
		gap: var(--page-section-gap);
	}
	.today-heading,
	.title,
	.section-header,
	.market-identity,
	.market-caption p,
	.section-header a,
	.watch-empty a {
		display: flex;
		align-items: center;
	}
	.today-actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.today-heading,
	.section-header {
		justify-content: space-between;
		gap: 12px;
	}
	.today-heading {
		align-items: flex-start;
		margin: 0;
	}
	.today-heading .title {
		align-items: baseline;
		flex-wrap: wrap;
		gap: 4px 12px;
		min-width: 0;
	}
	.today-toolbar {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		flex-wrap: wrap;
		gap: 8px 12px;
		min-width: 0;
		margin-left: auto;
	}
	.today-updated {
		color: var(--muted);
		font-size: 0.8rem;
		white-space: nowrap;
	}
	.data-status {
		white-space: nowrap;
	}
	.title {
		gap: 12px;
		min-width: 0;
	}
	.title time,
	.market-caption p {
		color: var(--muted);
		font-size: 13px;
	}
	.title time {
		display: flex;
		align-items: center;
		gap: 6px;
		white-space: nowrap;
	}
	.market-grid,
	.secondary-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: var(--panel-gap);
	}
	.market-ai-panels {
		display: grid;
		gap: var(--panel-gap);
	}
	.market-ai-panels > :global(.ai-analysis) {
		margin-block: 0;
	}
	.owner-data,
	.market-ai-panels:not(:empty),
	.secondary-grid {
		margin-top: var(--panel-gap);
	}
	.market-grid:has(.market-card:only-child),
	.secondary-grid:not(.with-sectors) {
		grid-template-columns: minmax(0, 1fr);
	}
	.market-card {
		min-width: 0;
		overflow: hidden;
	}
	@media (min-width: 768px) {
		.market-grid:has(.market-card + .market-card):not(:has(.market-pending)) {
			grid-template-rows: repeat(5, auto);
			row-gap: 0;

			.market-card {
				display: grid;
				grid-row: 1 / span 5;
				grid-template-rows: subgrid;
			}
			.market-body {
				display: grid;
				grid-row: span 4;
				grid-template-rows: subgrid;
			}
		}
	}
	.goal-links a {
		border: 1px solid var(--border);
		border-radius: var(--control-radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
	}
	.market-hero {
		background: var(--research-jp);
		display: grid;
		grid-template-columns: minmax(0, 1.23fr) minmax(0, 1fr);
		gap: 1px;
		align-items: center;
		min-height: clamp(152px, 14vw, 220px);
		padding: clamp(14px, 2vw, 26px);
		position: relative;
	}
	.us-hero {
		background: var(--research-us);
	}
	.market-hero.compact-market-hero {
		grid-template-columns: minmax(0, 1fr);
		min-height: 0;
		background: var(--panel-raised);
		padding: 12px 16px;
	}
	.market-headline {
		position: relative;
		z-index: 1;
		min-width: 0;
	}
	.market-identity {
		flex-wrap: wrap;
		gap: 5px 9px;
		margin-bottom: 15px;
	}
	.market-identity h2 {
		font-size: clamp(15px, 1.55vw, 22px);
		font-weight: 790;
		white-space: nowrap;
	}
	.market-session {
		color: var(--muted);
		font-size: 12px;
		white-space: nowrap;
	}
	.market-story {
		font-size: clamp(18px, 2.08vw, 30px);
		font-weight: 790;
		line-height: 1.42;
		letter-spacing: -0.035em;
		text-wrap: pretty;
	}
	.market-hero img {
		min-width: 0;
		width: 100%;
		height: auto;
		max-height: 180px;
		object-fit: contain;
		display: block;
	}
	.flag {
		display: inline-grid;
		place-items: center;
		flex: 0 0 auto;
		width: 23px;
		height: 16px;
		overflow: hidden;
		border-radius: 4px;
		background: #fff;
		border: 1px solid #c7d7d2;
	}
	.flag i {
		width: 8px;
		height: 8px;
		background: #d52845;
		border-radius: 50%;
	}
	.flag-us {
		background: repeating-linear-gradient(to bottom, #ba3753 0 1.15px, white 1.15px 2.3px);
		position: relative;
	}
	.flag-us i {
		position: absolute;
		left: 0;
		top: 0;
		width: 10px;
		height: 8px;
		border-radius: 0;
		background: radial-gradient(circle, white 0.55px, #31548d 0.6px) 0 0 / 2px 2px;
	}
	.session-note,
	.market-pending p {
		margin-top: 8px;
		font-size: 12px;
		color: var(--muted);
	}
	.market-body {
		padding: 15px clamp(14px, 2vw, 26px) 19px;
		min-height: 114px;
	}
	.market-benchmark {
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 6px 10px;
	}
	.market-benchmark > div {
		display: grid;
		gap: 0;
		min-width: 0;
	}
	.market-benchmark span,
	.market-benchmark p {
		color: var(--muted);
		font-size: 12px;
		font-weight: 620;
	}
	.coverage-note {
		margin: 9px 0 0;
		color: var(--muted);
		font-size: 12px;
		line-height: 1.5;
	}
	.market-benchmark strong {
		font-size: clamp(20px, 2.65vw, 32px);
		line-height: 1.25;
		font-weight: 760;
	}
	.market-benchmark p {
		text-align: right;
	}
	.market-scope strong {
		font-size: var(--section-heading-size);
	}
	.coverage-count {
		white-space: nowrap;
	}
	.up {
		background: var(--research-up);
	}
	.flat {
		background: var(--research-flat);
	}
	.down {
		background: var(--research-down);
	}
	.breadth-legend {
		margin: 11px 0 0;
		display: flex;
		justify-content: space-between;
		gap: 4px;
	}
	.breadth-legend div,
	.breadth-legend dt {
		display: flex;
		align-items: center;
		gap: 5px;
	}
	.breadth-legend dt {
		font-size: 12px;
		color: var(--muted);
		white-space: nowrap;
	}
	.breadth-legend i {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		flex: none;
	}
	.breadth-legend dd {
		font-weight: 730;
		margin: 0;
	}
	.market-caption {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px 14px;
		margin-top: 8px;
	}
	.market-caption p {
		flex-wrap: wrap;
		gap: 5px 9px;
	}
	.market-caption time {
		white-space: nowrap;
	}
	.market-method {
		color: var(--muted);
		font-size: 12px;
		margin-left: auto;
		text-align: right;
	}
	.market-method summary {
		min-height: 30px;
		cursor: pointer;
	}
	.market-method p {
		max-width: 280px;
		text-align: left;
	}
	.summary-panel {
		padding: var(--panel-padding);
	}
	.section-header h2 {
		font-size: var(--section-heading-size);
		font-weight: 700;
	}
	.section-header a,
	.watch-empty a {
		gap: 5px;
		color: var(--brand);
		font-size: 12px;
		font-weight: 730;
		white-space: nowrap;
		min-height: 36px;
	}
	.summary-panel ul {
		padding: 0;
		margin: 10px 0 0;
		list-style: none;
	}
	.summary-panel li + li {
		border-top: 1px solid var(--border);
	}
	.sector-list a {
		min-height: 44px;
		display: grid;
		grid-template-columns: minmax(0, 1.25fr) minmax(40px, 1fr) 62px;
		gap: 7px;
		align-items: center;
	}
	.sector-list strong {
		text-align: right;
	}
	.sector-name,
	.watch-name {
		min-width: 0;
	}
	.sector-name {
		display: flex;
		align-items: center;
		gap: 6px;
		font-weight: 630;
		overflow-wrap: anywhere;
	}
	.watch-list a {
		min-height: 57px;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.watch-name {
		flex: 1 1 100px;
		overflow-wrap: anywhere;
	}
	.watch-name small,
	.watch-price small {
		display: block;
		color: var(--muted);
		font-size: 11px;
	}
	.watch-price {
		text-align: right;
		white-space: nowrap;
	}
	.watch-price small.positive {
		color: var(--positive);
	}
	.watch-price small.negative {
		color: var(--negative);
	}
	.watch-empty {
		padding: 12px 0;
		color: var(--muted);
	}
	.watch-empty {
		display: grid;
		gap: 6px;
		justify-items: start;
	}
	.goal-links {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr));
		gap: 11px;
		margin-top: 8px;
	}
	.goal-links a {
		min-height: 66px;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px;
		border-radius: 13px;
		font-size: 13px;
		font-weight: 730;
	}
	.goal-links i {
		display: grid;
		place-items: center;
		flex: none;
		width: 34px;
		height: 34px;
		border-radius: 10px;
		background: var(--brand-soft);
		color: var(--positive);
	}
	.goal-links i[data-goal='B'] {
		background: var(--warn-soft);
		color: var(--warning);
	}
	.goal-links i[data-goal='F'] {
		background: var(--research-us);
		color: var(--text);
	}
	.goal-links i[data-goal='V'] {
		background: var(--panel-raised);
		color: var(--chart-b);
	}
	.goal-links i[data-goal='T'] {
		background: var(--research-inverse-soft);
		color: var(--negative);
	}
	.summary-panel li a:hover,
	.section-header a:hover {
		color: var(--brand);
	}
	.goal-links a:hover {
		border-color: var(--brand);
		background: var(--panel-raised);
	}
	.owner-publish summary {
		cursor: pointer;
		font-weight: 740;
	}
	.collection-progress {
		margin-bottom: var(--panel-gap);
		padding-bottom: var(--panel-gap);
		border-bottom: 1px solid var(--border);
	}
	.collection-progress > div {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 6px 12px;
		align-items: center;
		margin-top: 12px;
	}
	.collection-target,
	.collection-progress progress {
		grid-column: 1 / -1;
	}
	.collection-progress progress {
		width: 100%;
		accent-color: var(--positive);
	}
	.owner-publish p {
		color: var(--muted);
		margin-top: 10px;
	}
	.publish-forms {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 15px;
		margin-top: 12px;
	}
	.publish-forms form {
		display: grid;
		gap: 8px;
	}
	.publish-forms input {
		min-width: 0;
		border: 1px solid var(--border);
		border-radius: 8px;
		padding: 7px;
		background: var(--bg);
	}
	@media (max-width: 1000px) and (min-width: 768px) {
		.title {
			flex-wrap: wrap;
			row-gap: 3px;
		}
		.market-hero {
			padding: 12px;
		}
		.market-session {
			width: 100%;
		}
	}
	@media (max-width: 767px) {
		.today-heading {
			gap: 8px;
		}
		.today-toolbar {
			width: 100%;
			justify-content: flex-start;
			gap: 6px 10px;
		}
		.today-toolbar :global(.market-tabs) {
			width: auto;
			flex: 1 1 auto;
		}
		.today-updated {
			display: none;
		}
		.data-status {
			margin-left: auto;
		}
		.today-actions {
			flex: 1 1 100%;
		}
		.today-actions :global(.button) {
			flex: 1;
		}
		.title {
			justify-content: space-between;
			gap: 6px;
		}
		.title time {
			font-size: 11px;
		}
		.title time :global(svg) {
			display: none;
		}
		.market-grid,
		.secondary-grid,
		.publish-forms {
			grid-template-columns: minmax(0, 1fr);
			gap: 13px;
		}
		.market-hero {
			min-height: 139px;
			grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
			padding: 12px;
		}
		.market-identity {
			margin-bottom: 9px;
		}
		.market-caption {
			align-items: flex-start;
			margin-top: 6px;
		}
		.market-caption p,
		.market-method {
			font-size: 11px;
		}
		.section-header a {
			min-height: 44px;
		}
	}
	@media (prefers-reduced-motion: no-preference) {
		.goal-links a,
		.summary-panel li a {
			transition:
				background-color 160ms ease,
				border-color 160ms ease,
				color 160ms ease;
		}
	}
</style>
