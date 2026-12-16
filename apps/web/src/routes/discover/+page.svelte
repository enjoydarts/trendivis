<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import type { InsightsFilters, InsightsMarket } from '@trendivis/contracts';
	import GoalPicker from '$lib/insights/GoalPicker.svelte';
	import MarketTabs from '$lib/insights/MarketTabs.svelte';
	import CompanyRows from '$lib/insights/CompanyRows.svelte';
	import {
		formatCurrency,
		goalNames,
		marketVenueLabel,
		type InsightGroup,
		type InsightsGoal,
		type InsightsMarketChoice
	} from '$lib/insights/types.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const dataState = $derived(
		data as unknown as {
			pendingMarkets?: InsightsMarket[];
			marketErrors?: { market: InsightsMarket; stale: boolean }[];
		}
	);
	type DiscoveryPreset =
		'uptrend' | 'drop' | 'momentum' | 'volume' | 'lowVolatility' | 'trendChange' | 'benchmark';
	let yenBudgetInput = $state<HTMLInputElement>();
	let dollarBudgetInput = $state<HTMLInputElement>();
	type DiscoverGroup = Omit<InsightGroup, 'items'> & {
		snapshot: InsightGroup['snapshot'] & { scope?: 'full' | 'imported' };
		unknownByGoal?: Partial<Record<InsightsGoal, number>>;
		relaxations?: Partial<Record<InsightsGoal, number>>;
		discoveryReasons?: Record<string, string>;
		missing52Week?: number;
	};
	const groups = $derived(data.groups as DiscoverGroup[]);
	const combinedItems = $derived(data.items);
	const pagination = $derived(
		data.pagination as {
			page: number;
			totalPages: number;
			totalMatches: number;
			first: number;
			last: number;
		}
	);
	const combinedDiscoveryReasons = $derived(
		Object.fromEntries(
			groups.flatMap((group) =>
				Object.entries(group.discoveryReasons ?? {}).map(([id, reason]) => [
					`${group.market}:${id}`,
					reason
				])
			)
		)
	);
	const market = $derived(data.market as InsightsMarketChoice);
	const filters = $derived(
		data.filters as typeof data.filters & {
			sectorJP?: string;
			sectorUS?: string;
			venueJP?: string;
			venueUS?: string;
		}
	);
	const savedIds = $derived(data.savedIds ?? []);
	const selectedGoals = $derived((filters.goals ?? []) as InsightsGoal[]);
	const unavailableGoals = $derived(
		(Object.keys(goalNames) as InsightsGoal[]).filter((goal) => !data.availableGoals.includes(goal))
	);
	const companyFilters = $derived(filters as InsightsFilters);
	const actionStatus = $derived(
		form as typeof form & {
			saved?: boolean;
			market?: string;
			instrumentId?: string;
			message?: string;
		}
	);
	const pendingMarkets = $derived(dataState.pendingMarkets ?? []);
	const marketErrors = $derived(dataState.marketErrors ?? []);
	const preset = $derived(
		(data as typeof data & { preset?: DiscoveryPreset | null }).preset ?? null
	);
	const presets = $derived(
		(
			data as typeof data & {
				presets?: Partial<
					Record<DiscoveryPreset, { name: string; description: string; condition: string }>
				>;
			}
		).presets
	);
	const searchUrl = $derived.by(() => {
		const params = new URLSearchParams();
		params.set('market', market);
		if (preset) params.set('preset', preset);
		if (filters.q) params.set('q', filters.q);
		for (const goal of selectedGoals) params.append('goals', goal);
		if (filters.budgetYen !== undefined && data.canBudgetYen)
			params.set('budgetYen', String(filters.budgetYen));
		if (filters.budgetUsd !== undefined) params.set('budgetUsd', String(filters.budgetUsd));
		if (filters.sort) params.set('sort', filters.sort);
		if (filters.sector) params.set('sector', filters.sector);
		if (filters.venue) params.set('venue', filters.venue);
		if (filters.sectorJP) params.set('sectorJP', filters.sectorJP);
		if (filters.sectorUS) params.set('sectorUS', filters.sectorUS);
		if (filters.venueJP) params.set('venueJP', filters.venueJP);
		if (filters.venueUS) params.set('venueUS', filters.venueUS);
		for (const key of ['snapshotJP', 'snapshotUS']) {
			const value = page.url.searchParams.get(key);
			if (value) params.set(key, value);
		}
		return params.toString();
	});

	function presetQuery(next?: string) {
		const params = new URLSearchParams(searchUrl);
		if (next) params.set('preset', next);
		else params.delete('preset');
		return params.toString();
	}

	function pageQuery(nextPage: number) {
		const params = new URLSearchParams(searchUrl);
		for (const group of groups) params.set(`snapshot${group.market}`, group.snapshot.id);
		params.set('page', String(nextPage));
		return params.toString();
	}

	function marketQuery(next: InsightsMarketChoice) {
		const params = new URLSearchParams(searchUrl);
		params.set('market', next);
		if (next !== 'US') params.delete('budgetUsd');
		return params.toString();
	}

	function confirmMarketChange(event: MouseEvent, next: InsightsMarketChoice) {
		if (
			filters.budgetUsd !== undefined &&
			next !== 'US' &&
			!window.confirm('米ドル予算を解除して市場を切り替えますか？')
		) {
			event.preventDefault();
		}
	}

	function clearDollarBudget() {
		if (yenBudgetInput?.value && dollarBudgetInput) dollarBudgetInput.value = '';
	}

	function clearYenBudget() {
		if (dollarBudgetInput?.value && yenBudgetInput) yenBudgetInput.value = '';
	}

	function marketName(market: InsightsMarket) {
		return market === 'JP' ? '日本' : '米国';
	}

	function activeFilters() {
		const active: string[] = [];
		if (filters.budgetYen !== undefined && data.canBudgetYen)
			active.push(`円予算 ${formatCurrency(filters.budgetYen, 'JPY')}`);
		if (filters.budgetUsd !== undefined)
			active.push(`米ドル予算 ${formatCurrency(filters.budgetUsd, 'USD')}`);
		if (filters.q) active.push(`検索: ${filters.q}`);
		for (const key of market === 'ALL' ? (['JP', 'US'] as const) : [market]) {
			const code = selectedSector(key);
			const sector = sectorOptions(key).find((entry) => entry.code === code);
			if (sector) active.push(`${market === 'ALL' ? `${marketName(key)} · ` : ''}${sector.name}`);
		}
		return active;
	}

	function sectorOptions(key: InsightsMarket) {
		return data.sectors.find((item) => item.market === key)?.options ?? [];
	}

	function selectedSector(key: InsightsMarket) {
		return (
			(key === 'JP' ? filters.sectorJP : filters.sectorUS) ??
			(market === key ? filters.sector : '') ??
			''
		);
	}

	const activeConditions = $derived(activeFilters());

	function removeGoalQuery(goal: InsightsGoal) {
		const params = new URLSearchParams(searchUrl);
		params.delete('goals');
		for (const selected of selectedGoals) {
			if (selected !== goal) params.append('goals', selected);
		}
		for (const key of ['cursorJP', 'cursorUS', 'page']) params.delete(key);
		return params.toString();
	}

	function retryMarketQuery(retryMarket: InsightsMarket) {
		const params = new URLSearchParams(searchUrl);
		for (const key of [`snapshot${retryMarket}`, `cursor${retryMarket}`, 'page'])
			params.delete(key);
		return params;
	}

	const unknownHelp: Record<InsightsGoal, string> = {
		B: '終値または円換算に必要な為替',
		D: '対象期間の配当または終値',
		G: '比較できる2期分の売上・営業利益',
		F: '自己資本比率または同業比較',
		V: '実績PERまたは同業比較',
		T: '移動平均を計算する価格履歴'
	};
</script>

{#snippet venueFilter(
	market: InsightsMarket,
	name: string,
	label: string,
	value: string | undefined
)}
	{@const options = data.venues.find((entry) => entry.market === market)?.options ?? []}
	{#if options.length}<label>
			{label}
			<select {name} value={value ?? ''}>
				<option value="">すべて</option>
				{#each options as option (option)}
					<option value={option}>{marketVenueLabel(market, option)}</option>
				{/each}
			</select>
		</label>{/if}
{/snippet}

{#snippet sectorFilter(key: InsightsMarket, name: string, label: string)}
	{@const options = sectorOptions(key)}
	{@const selected = selectedSector(key)}
	{#if options.length || selected}
		<label>
			{label}
			<select {name} value={selected}>
				<option value="">すべての業種</option>
				{#if selected && !options.some(({ code }) => code === selected)}
					<option value={selected}>現在の業種指定</option>
				{/if}
				{#each options as option (option.code)}
					<option value={option.code}>{option.name}</option>
				{/each}
			</select>
		</label>
	{/if}
{/snippet}

<svelte:head><title>銘柄を探す · Trendivis</title></svelte:head>

{#if data.changes}
	<div class="discover-page">
		<header class="page-heading research-page-header">
			<div>
				<h1>今日の変化</h1>
				<a href={resolve('/discover')}>目的から探す・条件検索</a>
			</div>
			<MarketTabs
				value={market}
				path="/discover"
				query={(market) => new URLSearchParams({ view: 'changes', market }).toString()}
			/>
		</header>
		{#each data.changes.markets as edition (edition.snapshotId)}
			<p>
				{edition.market === 'JP' ? '日本' : '米国'} · {edition.session} · 前取引日比を確認できた普通株
				{edition.compared} / {edition.total} 銘柄
			</p>
		{/each}
		<form method="GET" action={resolve('/discover')} class="research-filter-controls">
			<input type="hidden" name="view" value="changes" />
			<input type="hidden" name="market" value={market} />
			{#if page.url.searchParams.get('snapshotId')}<input
					type="hidden"
					name="snapshotId"
					value={page.url.searchParams.get('snapshotId')}
				/>{/if}
			<label
				>変化の種類
				<select name="rule" value={page.url.searchParams.get('rule') ?? ''}>
					<option value="">すべて</option>
					<option value="SMA20_UP">20日平均を上抜け</option>
					<option value="SMA20_DOWN">20日平均を下抜け</option>
					<option value="RVOL20_SPIKE">出来高が増加</option>
					<option value="RSI14_LOW">RSIが30を下回る</option>
					<option value="RSI14_RECOVER">RSIが30以上に戻る</option>
				</select>
			</label>
			<button class="button">絞り込む</button>
		</form>
		{#if !data.changes.events.length}<p role="status">
				{data.changes.markets.length
					? 'この条件に一致した変化はありません。'
					: 'この市場の朝刊は準備中です。'}
			</p>{/if}
		<ol class="change-list">
			{#each data.changes.events.slice(0, 25) as item (item.id)}
				{@const query = new URLSearchParams({
					market: item.market,
					event: item.id,
					snapshotId: item.snapshotId,
					returnTo: page.url.pathname + page.url.search + '#change-' + item.id
				})}
				<li id={`change-${item.id}`}>
					<strong>{item.name} ({item.symbol})</strong><span>{item.session} · {item.title}</span>
					<a
						href={resolve(
							`/companies/${encodeURIComponent(item.instrumentId)}?${query}#price-analysis`
						)}>チャートで確認</a
					>
				</li>
			{/each}
		</ol>
		{#if data.changes.events.length > 25 || data.changesPage > 1}
			<nav aria-label="変化一覧のページ">
				{#each [data.changesPage - 1, data.changesPage + 1] as target (target)}
					{#if target >= 1 && (target < data.changesPage || data.changes.events.length > 25)}
						{@const params = new URLSearchParams(page.url.searchParams)}
						{@const link = (() => {
							params.set('changesPage', String(target));
							return `/discover?${params}` as const;
						})()}
						<a class="button" href={resolve(link)}>{target < data.changesPage ? '前へ' : '次へ'}</a>
					{/if}
				{/each}
			</nav>
		{/if}
	</div>
{:else}
	<div class="discover-page">
		<header class="page-heading research-page-header">
			<div>
				<h1>銘柄を探す</h1>
				<p>目的を選ぶと、条件と根拠を確認できます。</p>
				{#if data.renewalEnabled}<a href={resolve(`/discover?view=changes&market=${market}`)}
						>今日の変化を見る</a
					>{/if}
			</div>
			<MarketTabs
				value={market}
				path="/discover"
				query={marketQuery}
				onNavigate={confirmMarketChange}
			/>
		</header>
		<p class="search-scope">
			{market === 'ALL'
				? '検索対象: 日本株と米国株'
				: market === 'JP'
					? '検索対象: 日本株'
					: '検索対象: 米国株'}
			{#if filters.q}
				· 「{filters.q}」で検索中{/if}
		</p>

		<form method="GET" action={resolve('/discover')} class="filters research-filter-controls">
			<input type="hidden" name="market" value={market} />
			{#if preset}<input type="hidden" name="preset" value={preset} />{/if}
			{#each ['snapshotJP', 'snapshotUS'] as name (name)}
				{@const version = page.url.searchParams.get(name)}
				{#if version}<input type="hidden" {name} value={version} />{/if}
			{/each}
			<section class="preset-section" aria-labelledby="preset-heading">
				<div class="preset-heading">
					<h2 id="preset-heading">目的から探す</h2>
					<p>保存済みの日足集計で条件を判定します。足りない履歴を推測して補いません。</p>
				</div>
				<div class="preset-grid">
					<a
						class:preset-active={preset === null}
						class="preset-card"
						href={resolve(`/discover?${presetQuery()}`)}
					>
						<strong>すべての銘柄</strong><span>集計済み銘柄を確認</span>
					</a>
					{#if presets}{#each Object.entries(presets) as [key, definition] (key)}
							<a
								class:preset-active={preset === key}
								class="preset-card"
								href={resolve(`/discover?${presetQuery(key)}`)}
							>
								<strong>{definition.name}</strong><span>{definition.description}</span><small
									>抽出条件: {definition.condition}</small
								>
							</a>
						{/each}{/if}
				</div>
				{#if !presets?.nearHigh52Week}
					<p class="preset-limits">
						選択中の保存データには52週分の終値履歴がないため、「52週高値に近い」銘柄は表示できません。
					</p>
				{/if}
			</section>
			{#if data.availableGoals.length}
				<GoalPicker selected={selectedGoals} unavailable={unavailableGoals} />
			{/if}
			{#if selectedGoals.length || activeConditions.length}
				<div class="active-conditions" aria-label="選択中の条件">
					{#each selectedGoals as goal (goal)}
						<a
							class="condition-chip"
							href={resolve(`/discover?${removeGoalQuery(goal)}`)}
							aria-label={`${goalNames[goal]}の条件を外す`}
						>
							{goalNames[goal]} <span aria-hidden="true">×</span>
						</a>
					{/each}
					{#each activeConditions as condition (condition)}<span class="condition-chip"
							>{condition}</span
						>{/each}
				</div>
			{/if}
			<details class="advanced">
				<summary>条件を調整</summary>
				<div class="advanced-fields">
					<label class="company-search-field"
						>会社名・コード・ティッカー<input
							id="company-search"
							type="search"
							name="q"
							value={filters.q ?? ''}
							placeholder="例: 蒼波部品 / 7203 / AAPL"
						/></label
					>
					{#if data.canBudgetYen}<label
							>円での予算<input
								type="number"
								min="1"
								step="1"
								name="budgetYen"
								id="yen-budget"
								bind:this={yenBudgetInput}
								oninput={clearDollarBudget}
								value={filters.budgetYen ?? ''}
								placeholder="100000"
								inputmode="numeric"
							/></label
						>{/if}
					{#if market === 'US'}
						<label
							>米ドルでの予算<input
								type="number"
								min="1"
								step="0.01"
								name="budgetUsd"
								id="dollar-budget"
								bind:this={dollarBudgetInput}
								oninput={clearYenBudget}
								value={filters.budgetUsd ?? ''}
								placeholder="1000"
								inputmode="decimal"
							/></label
						>
						<p class="budget-help">予算は円または米ドルのどちらか一つを入力してください。</p>
					{/if}
					<label
						>並べ替え<select name="sort" value={filters.sort ?? 'code_asc'}
							><option value="code_asc">コード順</option>
							{#if data.availableSorts.includes('cost_asc')}<option value="cost_asc"
									>金額が小さい順</option
								>{/if}{#if data.availableSorts.includes('yield_desc')}<option value="yield_desc"
									>配当利回り順</option
								>{/if}{#if data.availableSorts.includes('change_desc')}<option value="change_desc"
									>前日比順</option
								>{/if}</select
						></label
					>
					{#if market === 'ALL'}
						{@render sectorFilter('JP', 'sectorJP', '日本の業種')}
						{@render sectorFilter('US', 'sectorUS', '米国の業種')}
						{@render venueFilter('JP', 'venueJP', '日本の市場区分', filters.venueJP)}
						{@render venueFilter('US', 'venueUS', '米国の取引所', filters.venueUS)}
					{:else}
						{@render sectorFilter(market, 'sector', '業種')}
						{@render venueFilter(
							market,
							'venue',
							market === 'JP' ? '市場区分' : '取引所',
							filters.venue
						)}
					{/if}
				</div>
			</details>
			<div class="filter-actions">
				<p>複数の目的を選ぶと、すべての条件に合う候補を表示します。</p>
				<button class="button primary" type="submit"
					>条件を適用 <span aria-hidden="true">→</span></button
				>
			</div>
		</form>

		<section class="results" aria-live="polite" aria-atomic="false">
			{#if pendingMarkets.length}
				<div class="pending-markets" role="status">
					<strong>市場データを準備しています</strong>
					<p>
						{pendingMarkets
							.map(marketName)
							.join('・')}の集計版はまだ利用できません。準備が整うまで対象日や候補数を表示しません。
					</p>
				</div>
			{/if}
			{#each marketErrors as marketError (marketError.market)}
				<aside class="market-error" role="status">
					<div>
						<strong>{marketName(marketError.market)}の集計版を読み込めません</strong>
						<p>
							{marketError.stale
								? '指定した過去の集計版が利用できません。'
								: 'この市場の集計版が利用できない状態です。'}他市場の検索結果は引き続き表示しています。
						</p>
					</div>
					<a href={resolve(`/discover?${retryMarketQuery(marketError.market)}`)}
						>最新の集計で再試行</a
					>
				</aside>
			{/each}
			{#if groups.length}
				<div class="results-heading">
					<div>
						<h2>検索結果</h2>
					</div>
					<p>
						{pagination.totalMatches.toLocaleString()}件が一致
					</p>
				</div>
				{#if combinedItems.length}
					<CompanyRows
						items={combinedItems}
						{savedIds}
						saveResult={actionStatus}
						filters={companyFilters}
						returnTo={page.url.searchParams.has('page')
							? `/discover?${pageQuery(pagination.page)}`
							: `/discover?${searchUrl}`}
						budgetYen={filters.budgetYen}
						budgetUsd={filters.budgetUsd}
						discoveryReasons={combinedDiscoveryReasons}
						showMarket={market === 'ALL'}
					/>
					{#if pagination.totalPages > 1}
						<nav class="pagination" aria-label="検索結果のページ送り">
							<div class="pagination-range">
								<strong
									>{pagination.first.toLocaleString()}〜{pagination.last.toLocaleString()}件</strong
								>
								<span> / {pagination.totalMatches.toLocaleString()}件</span>
							</div>
							<div class="pagination-controls">
								{#if pagination.page > 1}
									<a href={resolve(`/discover?${pageQuery(pagination.page - 1)}`)} aria-label="前へ"
										>← 前へ</a
									>
								{:else}
									<span class="pagination-disabled" aria-disabled="true">← 前へ</span>
								{/if}
								<span class="pagination-current">
									<strong>{pagination.page}</strong> / {pagination.totalPages}ページ
								</span>
								{#if pagination.page < pagination.totalPages}
									<a href={resolve(`/discover?${pageQuery(pagination.page + 1)}`)} aria-label="次へ"
										>次へ →</a
									>
								{:else}
									<span class="pagination-disabled" aria-disabled="true">次へ →</span>
								{/if}
							</div>
						</nav>
					{/if}
				{:else}
					<div class="no-results">
						<strong>条件に合う銘柄がありません</strong>
						<p>別の目的を選ぶか、検索条件を変更してください。</p>
					</div>
				{/if}
				{#each groups as group (group.market)}
					<section
						class="market-results"
						class:jp={group.market === 'JP'}
						class:us={group.market === 'US'}
						aria-labelledby={`results-${group.market}`}
					>
						<div class="market-results-heading">
							<div>
								<h3 id={`results-${group.market}`}>
									{marketName(group.market)}株の集計
									<span class="market-count">{group.counts.matched.toLocaleString()}銘柄</span>
								</h3>
								<p>{group.snapshot.session} · {group.snapshot.timeZone}</p>
								<p class="scope-note">
									{#if group.snapshot.scope === 'imported'}
										取り込み銘柄のみ · 市場全体の一覧ではありません
									{:else}
										市場全体 · {group.market === 'JP' ? '東証上場普通株' : 'NYSE・Nasdaq上場普通株'}
									{/if}
								</p>
							</div>
							<p>
								対象 <strong>{group.counts.total.toLocaleString()}</strong> 件 / 条件外 {group.counts.excluded.toLocaleString()}
								件 / 判定できず {group.counts.unknown.toLocaleString()} 件
							</p>
						</div>
						{#if group.missing52Week}
							<p class="scope-note">
								{group.missing52Week.toLocaleString()}銘柄は、52週分の分割調整済み終値を確認できず判定を保留しました。
							</p>
						{/if}
						{#if group.counts.unknown > 0 && group.unknownByGoal && Object.values(group.unknownByGoal).some((count) => (count ?? 0) > 0)}
							<aside class="unknown-explanation" aria-label="判定できなかった条件">
								<strong>判定できない理由</strong>
								<p>条件ごとの件数です。企業詳細で銘柄ごとの不足項目を確認できます。</p>
								<ul>
									{#each selectedGoals.filter((goal) => (group.unknownByGoal?.[goal] ?? 0) > 0) as goal (goal)}
										<li>
											<b>{goalNames[goal]}</b><span
												>{group.unknownByGoal?.[goal]?.toLocaleString()}銘柄</span
											><small>{unknownHelp[goal]}が不足</small>
										</li>
									{/each}
								</ul>
							</aside>
						{/if}
						{#if selectedGoals.length > 0 && group.relaxations}
							<nav
								class="relaxation-links"
								aria-label={`${marketName(group.market)}の条件を一つ外す`}
							>
								条件を一つ外して再検索:
								{#each selectedGoals.filter((goal) => group.relaxations?.[goal] !== undefined) as goal (goal)}
									<a href={resolve(`/discover?${removeGoalQuery(goal)}`)}
										>{goalNames[goal]}を外すと {group.relaxations?.[goal]?.toLocaleString()}件</a
									>
								{/each}
							</nav>
						{/if}
						{#if group.market === 'US' && filters.budgetYen !== undefined}
							<p class="fx-note">
								{group.snapshot.fx
									? `1米ドル = ${formatCurrency(group.snapshot.fx.rate, 'JPY')}（${group.snapshot.fx.date}）`
									: '為替の更新待ちです。米国株の円換算と円予算の判定は保留中です。'}
							</p>
						{/if}
					</section>
				{/each}
			{:else if !pendingMarkets.length && !marketErrors.length}
				<p class="empty-note">選択した市場の集計版はまだありません。</p>
			{/if}
		</section>
	</div>
{/if}

<style>
	.change-list {
		list-style: none;
		padding: 0;
	}
	.change-list li {
		display: grid;
		gap: 5px;
		border-top: 1px solid var(--border);
		padding: 12px 0;
	}
	.change-list li > a {
		color: var(--brand);
		font-weight: 650;
	}
	.discover-page > form:not(.filters) {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 10px;
	}
	.discover-page > form:not(.filters) label {
		flex: 1 1 220px;
	}
	.discover-page {
		max-width: 1280px;
		margin-inline: auto;
	}
	.page-heading {
		margin: 4px 0 22px;
		align-items: end;
	}
	.page-heading h1 {
		margin-top: 5px;
		font-size: clamp(26px, 4vw, 34px);
	}
	.page-heading p {
		margin-top: 8px;
		color: var(--muted);
	}
	.page-heading > div {
		min-width: 0;
	}
	.page-heading > div > a {
		color: var(--brand);
	}
	.filters {
		display: grid;
		gap: 18px;
		padding: clamp(17px, 2.5vw, 26px);
		border: 1px solid var(--border);
		border-radius: var(--radius, 18px);
		background: var(--surface);
		box-shadow: var(--research-shadow, 0 8px 24px rgb(23 47 51 / 4%));
	}
	input:not([type='checkbox']),
	select {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 8px 11px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--surface);
	}
	.button {
		min-height: 44px;
		padding: 0 16px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: transparent;
		font-weight: 650;
		white-space: nowrap;
	}
	.button.primary {
		color: var(--on-brand);
		border-color: var(--brand);
		background: var(--brand);
	}
	.advanced {
		border-top: 1px solid var(--border);
		padding-top: 14px;
		border-color: var(--border);
	}
	.advanced summary {
		min-height: 34px;
		cursor: pointer;
		color: var(--brand);
		font-weight: 650;
	}
	.advanced-fields {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 14px 16px;
		padding-top: 12px;
	}
	.advanced-fields label {
		display: grid;
		gap: 6px;
		color: var(--muted);
		font-size: 12px;
	}
	.budget-help {
		grid-column: 1 / -1;
		margin-top: -8px;
		color: var(--muted);
		font-size: 11px;
	}
	.filter-actions {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 14px;
	}
	.filter-actions p,
	.results-heading > p {
		color: var(--muted);
		font-size: 12px;
	}
	.results {
		padding-top: 30px;
	}
	.pending-markets {
		padding: 16px 0;
		border-bottom: 1px solid var(--border);
	}
	.pending-markets p {
		margin-top: 5px;
		color: var(--muted);
		font-size: 12px;
	}
	.market-error {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		margin: 10px 0;
		padding: 13px 15px;
		border: 1px solid var(--warning-border, var(--border));
		border-radius: 12px;
		background: var(--warning-soft, var(--surface));
	}
	.market-error strong {
		font-size: 12px;
	}
	.market-error p {
		margin-top: 4px;
		color: var(--muted);
		font-size: 11px;
	}
	.market-error a {
		flex: none;
		color: var(--brand);
		font-size: 11px;
		font-weight: 700;
	}
	.results-heading {
		display: flex;
		align-items: end;
		justify-content: space-between;
		gap: 12px;
		margin-bottom: 14px;
	}
	.results-heading h2 {
		margin-top: 4px;
		font-size: 22px;
	}
	.market-results {
		margin: 0 0 18px;
		padding: 20px clamp(16px, 2vw, 26px) 10px;
		border: 1px solid var(--border);
		border-radius: var(--radius, 18px);
		background: var(--surface);
		box-shadow: var(--research-shadow, 0 8px 24px rgb(23 47 51 / 4%));
	}
	.market-results.jp {
		--market-accent: var(--research-jp, #df4053);
	}
	.market-results.us {
		--market-accent: var(--research-us, #5678b7);
	}
	.market-results-heading h3 {
		display: flex;
		align-items: center;
		gap: 9px;
		font-size: 17px;
	}
	.market-count {
		padding: 4px 9px;
		border-radius: 999px;
		color: var(--selected-text);
		background: var(--brand-soft);
		font-size: 11px;
		font-weight: 650;
	}
	.preset-section {
		margin: 0 0 22px;
	}
	.preset-heading {
		display: flex;
		align-items: baseline;
		gap: 12px;
		flex-wrap: wrap;
		margin-bottom: 10px;
	}
	.preset-heading h2 {
		margin: 0;
		font-size: 17px;
	}
	.preset-heading p {
		margin: 0;
		color: var(--muted);
		font-size: 13px;
	}
	.preset-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
		gap: 10px;
	}
	.preset-card {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-height: 98px;
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 14px;
		color: inherit;
		text-decoration: none;
		background: var(--surface, white);
	}
	.preset-card:hover,
	.preset-card.preset-active {
		border-color: var(--accent);
		box-shadow: 0 0 0 1px var(--accent);
	}
	.preset-card span,
	.preset-card small {
		color: var(--muted);
		font-size: 12px;
		line-height: 1.5;
	}
	.preset-limits {
		margin: 9px 0 0;
		color: var(--muted);
		font-size: 12px;
	}
	.market-results-heading {
		display: flex;
		justify-content: space-between;
		align-items: end;
		gap: 12px;
		margin-bottom: 15px;
	}
	.market-results-heading h3 {
		font-size: 16px;
	}
	.market-results-heading div > p,
	.market-results-heading > p {
		margin-top: 5px;
		color: var(--muted);
		font-size: 11px;
	}
	.market-results-heading strong {
		color: var(--text);
		font: 650 14px var(--mono);
	}
	.unknown-explanation {
		margin: -3px 0 14px;
		padding: 12px 14px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--panel-raised, var(--surface));
	}
	.unknown-explanation > strong {
		font-size: 12px;
	}
	.unknown-explanation > p,
	.unknown-explanation small {
		color: var(--muted);
		font-size: 11px;
	}
	.unknown-explanation ul {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin: 9px 0 0;
		padding: 0;
		list-style: none;
	}
	.unknown-explanation li {
		display: grid;
		grid-template-columns: auto auto;
		gap: 3px 8px;
		padding: 7px 9px;
		border-radius: 8px;
		background: var(--surface);
		font-size: 11px;
	}
	.unknown-explanation li span {
		font-variant-numeric: tabular-nums;
	}
	.unknown-explanation li small {
		grid-column: 1 / -1;
	}
	.relaxation-links {
		display: flex;
		flex-wrap: wrap;
		gap: 7px 13px;
		margin: -3px 0 14px;
		color: var(--muted);
		font-size: 11px;
	}
	.relaxation-links a {
		color: var(--brand);
		font-weight: 650;
	}
	.fx-note {
		margin: -5px 0 14px;
		color: var(--warning);
		font-size: 12px;
	}
	.scope-note {
		margin-top: 4px;
		color: var(--warning);
		font-size: 11px;
	}
	.active-conditions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.condition-chip {
		min-height: 34px;
		display: inline-flex;
		align-items: center;
		padding: 5px 11px;
		border-radius: 999px;
		color: var(--selected-text);
		background: var(--brand-soft);
		font-size: 11px;
		font-weight: 650;
	}
	.pagination {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		margin: 0 0 25px;
		padding: 14px 16px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--surface);
		color: var(--muted);
		font-size: 13px;
	}
	.pagination-range {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 3px;
	}
	.pagination-range strong,
	.pagination-current strong {
		color: var(--text);
		font-variant-numeric: tabular-nums;
	}
	.pagination-controls {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.pagination-controls a,
	.pagination-disabled {
		min-height: 40px;
		display: inline-flex;
		align-items: center;
		padding: 0 12px;
		border: 1px solid var(--border);
		border-radius: 9px;
		background: var(--surface);
	}
	.pagination-controls a {
		color: var(--brand);
		font-weight: 650;
	}
	.pagination-controls a:hover {
		border-color: var(--brand);
	}
	.pagination-disabled {
		color: var(--muted);
		opacity: 0.65;
	}
	.pagination-current {
		white-space: nowrap;
	}
	.search-scope {
		margin: -10px 0 18px;
		color: var(--muted);
		font-size: 13px;
	}
	.no-results {
		padding: 24px 0;
		border-top: 1px solid var(--border);
	}
	.no-results p {
		margin-top: 5px;
		color: var(--muted);
		font-size: 13px;
	}
	@media (max-width: 650px) {
		.page-heading {
			align-items: start;
			flex-direction: column;
			gap: 8px;
		}
		.advanced-fields {
			grid-template-columns: 1fr;
		}
		.results-heading,
		.market-results-heading {
			align-items: start;
			flex-direction: column;
		}
		.filter-actions {
			align-items: start;
			flex-direction: column;
		}
		.filter-actions .button {
			width: 100%;
		}
		.filters {
			padding: 14px;
			border-radius: 15px;
		}
		.pagination {
			align-items: stretch;
			flex-direction: column;
			gap: 10px;
			padding: 12px;
		}
		.pagination-controls {
			justify-content: space-between;
		}
		.market-results {
			padding: 16px 13px 8px;
			border-radius: 15px;
		}
		.market-results-heading {
			gap: 8px;
		}
		.market-results-heading > p {
			display: flex;
			flex-wrap: wrap;
			gap: 5px;
		}
	}
</style>
