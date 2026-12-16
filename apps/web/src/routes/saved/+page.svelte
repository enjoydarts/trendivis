<script lang="ts">
	import { page } from '$app/state';
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import type { InsightsMarket } from '@trendivis/contracts';
	import MarketTabs from '$lib/insights/MarketTabs.svelte';
	import CompanyLogo from '$lib/insights/CompanyLogo.svelte';
	import {
		formatChange,
		formatCurrency,
		marketVenueLabel,
		formatPercent,
		goalNames,
		type InsightCompanyResult,
		type InsightsGoal
	} from '$lib/insights/types.ts';
	import type { PageProps } from './$types';

	type SavedItem = InsightCompanyResult & {
		market: InsightsMarket;
		snapshotId: string;
		goals: InsightsGoal[];
		budgetYen?: number;
		budgetUsd?: number;
		memo: string;
		version: number;
		savedAt: number;
		seenSnapshotId: string | null;
		snapshotSession?: string;
		snapshotScope?: 'full' | 'imported';
		changeState: string;
		previousValues: Record<string, number | null>;
		ai: { id: string; session: string; headline: string } | null;
	};

	let { data, form }: PageProps = $props();
	const market = $derived(data.market as InsightsMarket | 'ALL');
	const showing = $derived(
		page.url.searchParams.get('tab') ?? (data.renewal?.unreadCount ? 'unread' : 'all')
	);
	const items = $derived((data.items ?? []) as SavedItem[]);
	const comparisonParams = $derived(
		new URLSearchParams({
			symbols: items
				.slice(0, 4)
				.map((item) => item.market + ':' + item.company.code)
				.join(',')
		})
	);
	const status = $derived(
		form as { updated?: boolean; removed?: boolean; message?: string } | null
	);

	function confirmRemoval(event: SubmitEvent, item: SavedItem) {
		if (item.memo && !window.confirm('保存したメモも削除します。続けますか？'))
			event.preventDefault();
	}

	function formatSavedValue(value: number | null | undefined, goal: InsightsGoal, item: SavedItem) {
		if (value === null || value === undefined) return '確認できず';
		if (goal === 'B')
			return formatCurrency(
				value,
				item.market === 'US' && item.budgetUsd !== undefined ? 'USD' : 'JPY'
			);
		if (goal === 'V') return `${value.toFixed(1)}倍`;
		if (goal === 'T') return formatCurrency(value, item.market === 'JP' ? 'JPY' : 'USD');
		return formatPercent(value);
	}

	function companyUrl(item: SavedItem) {
		const params = new URLSearchParams({ market: item.market, snapshotId: item.snapshotId });
		if (item.goals.length) params.set('goals', item.goals.join(','));
		if (item.budgetYen !== undefined) params.set('budgetYen', String(item.budgetYen));
		if (item.budgetUsd !== undefined && item.market === 'US')
			params.set('budgetUsd', String(item.budgetUsd));
		params.set('returnTo', `/saved?market=${data.market}#saved-${item.market}-${item.company.id}`);
		return `${resolve('/companies/[id]', { id: item.company.id })}?${params.toString()}`;
	}
</script>

<svelte:head><title>気になる会社 · Trendivis</title></svelte:head>

<div class="saved-page">
	<header class="page-heading research-page-header">
		<div>
			<p class="eyebrow">YOUR SAVED COMPANIES</p>
			<h1>気になる銘柄</h1>
			<p>確認したい会社とメモを保存して、変化を追います。</p>
		</div>
		<div class="heading-actions research-page-actions">
			{#if items.length > 1}<a href={resolve(`/compare?${comparisonParams}`)}>保存銘柄を比べる</a
				>{/if}
			<a href={resolve('/discover')}>銘柄を探す <span aria-hidden="true">↗</span></a>
		</div>
	</header>
	<MarketTabs value={market} path="/saved" />
	{#if data.renewal}
		{#if page.url.searchParams.get('ack')}
			<form method="POST" action="?/undoChange">
				<input type="hidden" name="operation" value={page.url.searchParams.get('ack')} />
				<input type="hidden" name="market" value={market} />
				<button class="button">直前の確認を取り消す</button>
			</form>
		{/if}
		<nav class="heading-actions research-page-actions" aria-label="気になる銘柄の表示">
			<a
				href={resolve(`/saved?market=${market}&tab=unread`)}
				aria-current={showing === 'unread' ? 'page' : undefined}
				>未確認 ({data.renewal.unreadCount})</a
			>
			<a
				href={resolve(`/saved?market=${market}&tab=all`)}
				aria-current={showing === 'all' ? 'page' : undefined}>すべて</a
			>
			<a href={resolve('/review?tab=tracking')}>追跡中</a>
		</nav>
		{#if showing === 'unread'}
			<section class="renewal-saved">
				<h2 class="research-section-title">前回の確認以降の変化</h2>
				<form method="GET" action={resolve('/saved')} class="research-filter-controls">
					<input type="hidden" name="market" value={market} />
					<input type="hidden" name="tab" value="unread" />
					<label
						>変化の種類 <select name="rule" value={data.rule ?? ''}>
							<option value="">すべて</option>
							<option value="SMA20_UP">20日平均を上抜け</option>
							<option value="SMA20_DOWN">20日平均を下抜け</option>
							<option value="RVOL20_SPIKE">出来高が増加</option>
							<option value="GOAL_ENTER">保存条件に一致</option>
							<option value="GOAL_EXIT">保存条件から外れた</option>
						</select></label
					>
					<button class="button">絞り込む</button>
				</form>
				{#if data.renewal.saved.length}
					<ol>
						{#each data.renewal.saved as item (item.id)}
							{@const query = new URLSearchParams({
								market: item.market,
								event: item.id,
								snapshotId: item.snapshotId,
								returnTo: `/saved?market=${market}&tab=unread#change-${item.id}`
							})}
							<li id={`change-${item.id}`}>
								<div>
									<time>{item.session}</time> · {item.name} ({item.symbol})<br /><strong
										>{item.title}</strong
									>
								</div>
								<a
									href={resolve(
										`/companies/${encodeURIComponent(item.instrumentId)}?${query}#price-analysis`
									)}>チャートで確認</a
								>
								<form method="POST" action="?/ackChange">
									<input type="hidden" name="eventId" value={item.id} />
									<input type="hidden" name="market" value={market} />
									<button class="button">確認済み</button>
								</form>
							</li>
						{/each}
					</ol>
					<form method="POST" action="?/ackChange">
						<input type="hidden" name="market" value={market} />
						{#each data.renewal.saved.slice(0, 50) as event (event.id)}<input
								type="hidden"
								name="eventId"
								value={event.id}
							/>{/each}
						<button class="button"
							>表示順の先頭 {Math.min(50, data.renewal.saved.length)} 件を確認済みにする</button
						>
					</form>
				{:else}
					<p>
						表示できる未確認の変化はありません。{data.renewal.unjudgedCount
							? `${data.renewal.unjudgedCount}銘柄は判定に必要な値が不足しています。`
							: ''}
					</p>
				{/if}
			</section>
		{/if}
	{/if}
	{#if !data.renewal || showing !== 'unread'}
		{#if items.length}
			<div class="saved-summary">
				<strong>保存した銘柄 <span>{items.length}</span></strong>
				<p>価格と条件は市場ごとの最新集計日を基準にします。保存日時とは異なる場合があります。</p>
			</div>
		{/if}

		{#if status?.updated}<p class="status-message positive" role="status">
				メモを保存しました。
			</p>{/if}
		{#if status?.removed}<p class="status-message positive" role="status">
				保存を解除しました。
			</p>{/if}
		{#if status?.message}<p class="status-message warning" role="alert">{status.message}</p>{/if}

		{#if items.length}
			<div class="saved-list">
				{#each items as item (`${item.market}:${item.company.id}`)}
					{@const company = item.company}
					{@const changed =
						item.changeState !== 'unchanged' && item.seenSnapshotId !== item.snapshotId}
					{@const comparisonChecks = item.checks.filter(
						(check) => check.value != null && item.previousValues[check.goal] != null
					)}
					{@const purchaseCost = item.costYen ?? item.nativeCost}
					<article id={`saved-${item.market}-${company.id}`} class="saved-company">
						<header class="saved-heading">
							<div class="saved-company-identity">
								<CompanyLogo
									market={item.market}
									ticker={company.code}
									name={company.name}
									domain={company.officialDomain}
									size={48}
								/>
								<div>
									<span class="market-label" class:us={item.market === 'US'}>
										<span aria-hidden="true">{item.market}</span>
										{item.market === 'JP' ? '日本' : '米国'}
									</span>
									<span class="saved-at"
										>保存 {new Intl.DateTimeFormat('ja-JP', {
											dateStyle: 'medium'
										}).format(new Date(item.savedAt))}</span
									>
									{#if item.snapshotSession}<span class="snapshot-date">
											価格・条件の基準日 {item.snapshotSession}
											{#if item.snapshotScope === 'imported'}
												· 取り込み銘柄のみ{:else if item.snapshotScope === 'full'}
												· 市場全体{/if}
										</span>{/if}
									<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
									<h2><a href={companyUrl(item)}>{company.name}</a></h2>
									<p>
										{company.code} · {marketVenueLabel(
											item.market,
											company.venue
										)}{#if company.sectorName}
											· {company.sectorName}{/if}
									</p>
								</div>
							</div>
							{#if changed}<span class="change-tag">前回確認から変化</span
								>{:else if comparisonChecks.length}<span class="quiet-tag">変化なし</span>{/if}
						</header>
						{#if item.ai}
							<p class="saved-reason">
								<a href={resolve('/analyses/[id]', { id: item.ai.id })}>AI分析 {item.ai.session}</a>
								<span>{item.ai.headline}</span>
							</p>
						{/if}
						{#if item.goals.length}
							<div class="saved-reason">
								<span>保存した条件</span><b
									>{item.goals.map((goal) => goalNames[goal]).join(' · ')}</b
								>
							</div>
						{/if}
						{#if changed && comparisonChecks.length}
							<div class="change-summary">
								{#each comparisonChecks as check (check.goal)}
									<div>
										<span>{goalNames[check.goal]}</span><b
											class:positive={check.state === 'match'}
											class:warning={check.state === 'unknown'}
											>{check.state === 'match'
												? '該当'
												: check.state === 'excluded'
													? '条件外'
													: '判定できず'}</b
										><small
											>{formatSavedValue(item.previousValues[check.goal], check.goal, item)} → {formatSavedValue(
												check.value,
												check.goal,
												item
											)}</small
										>
									</div>
								{/each}
								<p class="change-explainer">
									保存した条件を最新の集計版で確認しました。前回値と今回値を並べています。
								</p>
							</div>
						{:else if company.close !== null || purchaseCost !== null || item.trailingYield !== null}
							<div class="quick-metrics">
								{#if company.close !== null}<div>
										<span>終値</span><b
											>{formatCurrency(company.close, item.market === 'JP' ? 'JPY' : 'USD')}</b
										>
									</div>{/if}
								{#if item.change !== null}<div>
										<span>前日比</span><b>{formatChange(item.change)}</b>
									</div>{/if}
								{#if company.averageVolume5 != null && company.priorAverageVolume25 != null && company.priorAverageVolume25 > 0}
									<div>
										<span>直近5日の平均出来高</span><b
											>{formatChange(company.averageVolume5 / company.priorAverageVolume25 - 1)}</b
										><small>その前の25日と比較</small>
									</div>
								{/if}
								{#if company.average25 !== null && company.priorAverage25 !== null}<div>
										<span>25日平均の向き</span><b
											>{company.average25 > company.priorAverage25
												? '前の期間より上'
												: company.average25 < company.priorAverage25
													? '前の期間より下'
													: '前の期間と同水準'}</b
										>
									</div>{/if}
								{#if purchaseCost !== null}<div>
										<span>目安</span><b
											>{formatCurrency(
												purchaseCost,
												item.costYen === null && item.market === 'US' ? 'USD' : 'JPY'
											)}</b
										>
									</div>{/if}
								{#if item.trailingYield !== null}
									<div><span>実績配当利回り</span><b>{formatPercent(item.trailingYield)}</b></div>
								{/if}
							</div>
						{/if}
						<form
							class="memo-form research-filter-controls"
							method="POST"
							action="?/update"
							use:enhance
						>
							<input type="hidden" name="market" value={item.market} /><input
								type="hidden"
								name="instrumentId"
								value={company.id}
							/><input type="hidden" name="version" value={item.version} />
							<label for={`memo-${item.market}-${company.id}`}>自分のメモ</label><textarea
								id={`memo-${item.market}-${company.id}`}
								name="memo"
								maxlength="500"
								placeholder="次に確認したいことをメモできます">{item.memo}</textarea
							>
							<div class="memo-actions">
								<span>{item.memo.length} / 500</span><button class="button" type="submit"
									>メモを保存</button
								>
							</div>
						</form>
						<footer class="saved-footer">
							<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
							<a class="details" href={companyUrl(item)}
								>会社の詳細を確認 <span aria-hidden="true">→</span></a
							>
							<form
								method="POST"
								action="?/remove"
								use:enhance
								onsubmit={(event) => confirmRemoval(event, item)}
							>
								<input type="hidden" name="market" value={item.market} /><input
									type="hidden"
									name="instrumentId"
									value={company.id}
								/><input type="hidden" name="version" value={item.version} />{#if item.memo}<input
										type="hidden"
										name="confirmMemo"
										value="yes"
									/>{/if}<button class="remove" type="submit">保存を解除</button>
							</form>
						</footer>
					</article>
				{/each}
			</div>
		{:else}
			<div class="empty-state">
				<p class="eyebrow">NO SAVED COMPANIES</p>
				<h2>まだ保存した会社はありません</h2>
				<p>気になった会社を保存すると、株価や選んだ条件を確認できます。</p>
				<a class="button primary" href={resolve('/discover')}>会社を探す</a>
			</div>
		{/if}
	{/if}
</div>

<style>
	.renewal-saved ol {
		padding: 0;
		list-style: none;
	}
	.renewal-saved li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
	}
	.renewal-saved li div {
		flex: 1 1 240px;
	}

	.saved-page {
		max-width: 1240px;
		margin-inline: auto;
	}
	.eyebrow {
		color: var(--muted);
		font: 650 10px/1.4 var(--mono);
		letter-spacing: 0.1em;
	}
	.page-heading {
		align-items: end;
		margin: 4px 0 24px;
	}
	.page-heading h1 {
		margin-top: 5px;
		font-size: clamp(26px, 4vw, 34px);
	}
	.page-heading p:not(.eyebrow) {
		margin-top: 8px;
		color: var(--muted);
	}
	.heading-actions > a,
	.details {
		color: var(--brand);
		font-size: 12px;
		font-weight: 650;
		white-space: nowrap;
	}
	.heading-actions {
		display: flex;
		align-items: center;
		gap: 16px;
	}
	.saved-summary p {
		max-width: 52ch;
		line-height: 1.55;
	}
	.snapshot-date {
		display: block;
		margin-top: 3px;
		color: var(--muted);
		font-size: 10px;
		line-height: 1.45;
	}
	.saved-summary {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
		margin: 26px 0 13px;
	}
	.saved-summary strong {
		font-size: 16px;
	}
	.saved-summary strong span {
		margin-left: 5px;
		color: var(--brand);
		font: 700 16px var(--mono);
	}
	.saved-summary p {
		color: var(--muted);
		font-size: 11px;
	}
	.saved-list {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		align-items: stretch;
		gap: 18px;
	}
	.saved-company {
		min-width: 0;
		display: flex;
		flex-direction: column;
		padding: clamp(16px, 2vw, 23px);
		border: 1px solid var(--border);
		border-radius: var(--radius, 18px);
		background: var(--surface);
		box-shadow: var(--research-shadow, 0 8px 24px rgb(23 47 51 / 4%));
	}
	.saved-heading {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
	}
	.saved-company-identity {
		display: flex;
		align-items: center;
		gap: 12px;
		min-width: 0;
	}
	.saved-company-identity > div {
		min-width: 0;
	}
	.saved-heading h2 {
		margin-top: 8px;
		font-size: 20px;
	}
	.saved-heading h2 a:hover {
		color: var(--brand);
	}
	.saved-heading p {
		margin-top: 4px;
		color: var(--muted);
		font-size: 11px;
	}
	.market-label {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		padding: 4px 8px;
		border-radius: 999px;
		color: var(--selected-text);
		background: var(--brand-soft);
		font-size: 10px;
		font-weight: 700;
		letter-spacing: 0.04em;
	}
	.market-label span {
		font: 700 9px var(--mono);
	}
	.market-label.us {
		color: var(--brand);
		background: var(--panel-raised);
	}
	.saved-at {
		display: inline-block;
		margin: 0 0 0 7px;
		color: var(--muted);
		font-size: 10px;
	}
	.change-tag,
	.quiet-tag {
		padding: 5px 8px;
		border-radius: 4px;
		color: var(--warning);
		background: var(--warn-soft);
		font-size: 11px;
		white-space: nowrap;
	}
	.quiet-tag {
		color: var(--muted);
		background: var(--panel-raised);
	}
	.saved-reason {
		display: flex;
		flex-direction: column;
		gap: 5px;
		margin: 18px 0 2px;
		padding: 12px 14px;
		border-radius: 10px;
		background: var(--panel-raised);
		font-size: 12px;
	}
	.saved-reason span,
	.quick-metrics span,
	.change-summary span {
		color: var(--muted);
	}
	.saved-reason b {
		font-weight: 600;
	}
	.quick-metrics,
	.change-summary {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 110px), 1fr));
		gap: 10px;
		padding: 17px 0;
		border-bottom: 1px solid var(--border);
	}
	.quick-metrics > div,
	.change-summary > div {
		display: grid;
		gap: 4px;
	}
	.quick-metrics span,
	.change-summary span {
		font-size: 10px;
	}
	.quick-metrics b,
	.change-summary b {
		font: 600 12px var(--mono);
	}
	.change-summary small {
		color: var(--text);
		font: 500 10px var(--mono);
	}
	.change-summary > div {
		min-width: 0;
		padding: 9px 10px;
		border-radius: 9px;
		background: var(--warn-soft);
	}
	.change-summary .change-explainer {
		grid-column: 1 / -1;
		padding: 0;
		background: transparent;
	}
	.change-explainer {
		flex-basis: 100%;
		color: var(--muted);
		font-size: 11px;
	}
	.positive {
		color: var(--positive);
	}
	.warning {
		color: var(--warning);
	}
	.memo-form {
		display: grid;
		gap: 6px;
		margin-top: 14px;
		padding: 13px;
		border-radius: 12px;
		background: var(--panel-raised);
	}
	.memo-form label {
		font-size: 11px;
		font-weight: 650;
	}
	textarea {
		width: 100%;
		min-height: 74px;
		padding: 9px 10px;
		resize: vertical;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: var(--surface);
		color: var(--text);
		font: inherit;
	}
	.memo-actions {
		display: flex;
		justify-content: space-between;
		align-items: center;
		color: var(--muted);
		font-size: 10px;
	}
	.button {
		min-height: 40px;
		padding: 0 12px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: transparent;
		font-size: 12px;
		font-weight: 650;
	}
	.button:hover {
		color: var(--selected-text);
		background: var(--brand-soft);
	}
	.saved-footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		margin-top: auto;
		padding-top: 13px;
	}
	.remove {
		min-height: 40px;
		padding: 0 9px;
		border: 0;
		background: transparent;
		color: var(--muted);
		font-size: 11px;
	}
	.remove:hover {
		color: var(--negative);
	}
	.empty-state {
		padding: 55px 0;
		text-align: center;
	}
	.empty-state h2 {
		margin-top: 8px;
		font-size: 20px;
	}
	.empty-state p:not(.eyebrow) {
		margin: 8px auto 18px;
		color: var(--muted);
	}
	.button.primary {
		color: var(--on-brand);
		border-color: var(--brand);
		background: var(--brand);
	}
	@media (max-width: 620px) {
		.page-heading {
			align-items: start;
			flex-direction: column;
			gap: 10px;
		}
		.saved-heading {
			align-items: start;
		}
		.saved-list {
			grid-template-columns: 1fr;
			gap: 12px;
		}
		.saved-summary {
			align-items: start;
			flex-direction: column;
			gap: 3px;
			margin-top: 19px;
		}
		.saved-reason {
			flex-direction: column;
			gap: 4px;
		}
		.quick-metrics,
		.change-summary {
			gap: 9px;
		}
	}
</style>
