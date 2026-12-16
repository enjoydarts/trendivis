<script lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import { companyLearningQuery, renewalLesson } from './learning-explanations.ts';
	import type { RenewalBrief, RenewalChange } from './renewal.ts';

	let { brief, market = 'ALL' }: { brief: RenewalBrief; market?: 'ALL' | 'JP' | 'US' } = $props();
	const date = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'Asia/Tokyo',
		month: 'numeric',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	});
	const states = {
		delayed: '更新が遅れています',
		waiting: '確定データ待ち',
		closed: '取引時間外',
		trading: '取引中',
		complete: '確定',
		unknown: '取引日程を確認できません'
	};
	const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });
	const saved = $derived.by(() => {
		const groups = new SvelteMap<string, RenewalChange[]>();
		for (const item of brief.saved) {
			const key = item.market + ':' + item.instrumentId;
			const list = groups.get(key) ?? [];
			if (list.length < 2) list.push(item);
			groups.set(key, list);
		}
		return [...groups.entries()].slice(0, 3);
	});
	const examples = $derived(brief.examples.slice(0, 3));
	const hasActivity = $derived(Boolean(brief.savedCount || brief.ready.length || examples.length));

	function companyUrl(item: RenewalChange) {
		const path = `/companies/${encodeURIComponent(item.instrumentId)}` as const;
		const params = new URLSearchParams({
			event: item.id,
			market: item.market,
			snapshotId: item.snapshotId,
			returnTo: `/today?market=${market}#brief-${item.id}`
		});
		return `${path}?${params}#price-analysis` as const;
	}

	function changeUrl(item: RenewalChange) {
		const params = new URLSearchParams({
			view: 'changes',
			market: item.market,
			snapshotId: item.snapshotId,
			rule: item.rule
		});
		return `/discover?${params}` as const;
	}

	function share(count: number, total: number) {
		return total ? `${number.format((100 * count) / total)}%` : '—';
	}
</script>

{#snippet actions(item: RenewalChange, personal: boolean)}
	<div class="actions">
		<a class="evidence-link" href={resolve(companyUrl(item))}
			>チャートで確認 <span aria-hidden="true">↗</span></a
		>
		<form method="POST" action={resolve('/review?/observe')}>
			<input type="hidden" name="eventId" value={item.id} />
			<input type="hidden" name="clientRequestId" value={item.id} />
			<button name="horizon-5" value="on">5取引日後に振り返る</button>
		</form>
		{#if personal}
			<form method="POST" action={resolve('/saved?/ackChange')}>
				<input type="hidden" name="eventId" value={item.id} />
				<input type="hidden" name="from" value="today" />
				<input type="hidden" name="market" value={market} />
				<button>確認済みにする</button>
			</form>
		{/if}
	</div>
{/snippet}

<section class="brief" aria-label="確定した市場の朝刊">
	{#if !brief.markets.length}
		<div class="brief-status panel panel-body">
			<p>市場の朝刊を準備しています。</p>
			<a class="text-link" href={resolve('/market-data')}>データの設定・取り込み状況を確認</a>
		</div>
	{:else}
		<div class="market-summaries">
			{#each brief.markets as item (item.market)}
				<article
					class="panel panel-body market-summary"
					aria-label={item.market === 'JP' ? '日本の朝刊' : '米国の朝刊'}
				>
					<p class="market-label">
						<strong>{item.market === 'JP' ? '日本' : '米国'}</strong>
						<time datetime={item.session}>{item.session}</time> ·
						<time datetime={item.cutoff}>{date.format(Date.parse(item.cutoff))} JST 集計</time>
						{#if item.state && item.state !== 'complete'}
							<span
								>· {states[item.state]}{item.state === 'delayed' && item.expectedSession
									? ` (${item.expectedSession}分)`
									: ''}</span
							>
						{/if}
					</p>
					<h2>{item.headline}</h2>
					<p>
						{item.market === 'JP' ? 'TOPIX' : 'S&P 500'}
						{item.indexReturn === null
							? '未取得'
							: `${item.indexReturn > 0 ? '+' : ''}${item.indexReturn.toFixed(2)}%`}
						· 上昇 {share(item.up, item.compared)} · 横ばい {share(item.flat, item.compared)} · 下落 {share(
							item.down,
							item.compared
						)}
					</p>
					<p class="market-count">
						比較可能な普通株 {item.compared.toLocaleString()}/{item.total.toLocaleString()}銘柄
						{#if item.previousSession}
							· <span
								>前取引日 <time datetime={item.previousSession}>{item.previousSession}</time></span
							>
						{/if}
						<a
							aria-label={item.market === 'JP' ? '日本市場の内訳' : '米国市場の内訳'}
							href={resolve(
								`/markets?market=${item.market}&snapshotId=${encodeURIComponent(item.snapshotId)}`
							)}>内訳</a
						>
					</p>
				</article>
			{/each}
		</div>
	{/if}
	{#if hasActivity}
		<div class="brief-columns" class:with-learning={examples.length > 0}>
			<div class="main-column">
				{#if brief.savedCount}
					<section class="panel panel-body activity-section">
						<header>
							<div>
								<h2 class="research-section-title">気になる銘柄の変化</h2>
								<p>{brief.savedCount}銘柄のうち {brief.unreadCount}銘柄に未確認の変化</p>
							</div>
							<a href={resolve(`/saved?market=${market}`)}>すべて見る</a>
						</header>
						{#if brief.unjudgedCount}<p class="muted">
								{brief.unjudgedCount}銘柄は判定に必要な日足または出来高が不足しています。
							</p>{/if}
						{#each saved as [key, group] (key)}
							<article class="change">
								<h3>{group[0]?.name} <small>{group[0]?.symbol}</small></h3>
								{#each group as item (item.id)}
									<div id={`brief-${item.id}`}>
										<p>{item.title} <small>{item.session}</small></p>
										{@render actions(item, true)}
									</div>
								{/each}
							</article>
						{:else}
							{#if brief.unjudgedCount < brief.savedCount}<p class="muted">
									確認できた銘柄に未確認の変化はありません。
								</p>{/if}
						{/each}
					</section>
				{/if}
				{#if brief.ready.length}
					<section class="panel panel-body activity-section">
						<header>
							<h2 class="research-section-title">振り返れるようになりました</h2>
							<a href={resolve('/review')}>振り返り一覧</a>
						</header>
						{#each brief.ready.slice(0, 2) as item (`${item.id}:${item.horizon}`)}
							<a class="review" href={resolve('/review/[id]', { id: item.id })}
								><strong>{item.name}</strong>
								<span
									>{item.question}
									{item.answer === null ? '判定を確認' : item.answer ? 'はい' : 'いいえ'}</span
								>
								<small>{item.horizon}取引日後 · {item.dueSession}</small>
							</a>
						{/each}
					</section>
				{/if}
				{#if examples.length}
					<section class="panel panel-body activity-section">
						<header>
							<h2 class="research-section-title">
								{brief.savedCount ? 'ほかに起きた変化' : '今日起きた変化'}
							</h2>
							<a href={resolve(`/discover?view=changes&market=${market}`)}>事象一覧</a>
						</header>
						{#each examples as item (item.id)}
							<article class="change" id={`brief-${item.id}`}>
								<h3>{item.name} <small>{item.symbol}</small></h3>
								<p>
									<a class="rule" href={resolve(changeUrl(item))}>{item.title}</a>
									<small>{item.session}</small>
								</p>
								{@render actions(item, false)}
							</article>
						{/each}
					</section>
				{/if}
			</div>
			{#if examples[0]}
				{@const item = examples[0]}
				{@const context = new URL(companyUrl(item), 'https://trendivis.invalid').searchParams}
				<aside class="panel panel-body" aria-labelledby="learning-heading">
					<h2 id="learning-heading" class="research-section-title">この動きの読み方</h2>
					<p>{item.question}</p>
					<a href={resolve(companyUrl(item))}>今日の根拠を見る</a>
					<a
						href={resolve(
							`/learn${companyLearningQuery(item.instrumentId, item.market, context)}#${renewalLesson(item.rule)}`
						)}>この指標の読み方</a
					>
				</aside>
			{/if}
		</div>
	{:else if brief.markets.length}
		<section class="panel panel-body activity-section" aria-labelledby="brief-today-heading">
			<h2 id="brief-today-heading" class="research-section-title">今日起きた変化</h2>
			<p class="muted">表示できる銘柄の変化はありません。</p>
		</section>
	{/if}
</section>

<style>
	.brief,
	.main-column {
		display: grid;
		gap: 1.25rem;
		min-width: 0;
	}
	.brief {
		margin: 0;
	}
	.market-summaries {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
		gap: clamp(12px, 2vw, 24px);
	}
	.market-summary {
		border-top: 2px solid var(--brand);
	}
	.market-label,
	.market-count,
	.muted,
	small {
		color: var(--muted);
		font-size: 0.8rem;
	}
	.market-label {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 2px 7px;
		line-height: 1.45;
	}
	.market-label strong {
		color: var(--text);
	}
	.market-summaries h2 {
		font-size: clamp(1rem, 1.65vw, 1.22rem);
		line-height: 1.35;
		letter-spacing: -0.015em;
		margin: 4px 0;
		overflow-wrap: anywhere;
	}
	.market-count {
		line-height: 1.45;
	}
	.market-count span,
	.market-count a {
		white-space: nowrap;
	}
	.market-count a {
		margin-inline-start: 6px;
	}
	p {
		margin: 0.3rem 0;
	}
	a {
		color: var(--brand);
	}
	.brief-columns.with-learning {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(170px, 27%);
		gap: clamp(12px, 3vw, 32px);
	}
	.activity-section > header {
		display: flex;
		align-items: start;
		justify-content: space-between;
		gap: 8px;
		margin-bottom: 9px;
	}
	.activity-section header p {
		font-size: 0.8rem;
		color: var(--muted);
	}
	.activity-section h2 {
		text-wrap: pretty;
	}
	header > a {
		flex-shrink: 0;
	}
	h2,
	h3 {
		margin: 0;
	}
	h3 {
		font-size: 1rem;
	}
	.change {
		padding: 12px 0;
		border-top: 1px solid var(--border);
	}
	.change > div + div {
		margin-top: 9px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 14px;
	}
	.actions a,
	.actions button {
		display: inline-flex;
		align-items: center;
		min-height: 36px;
	}
	.actions button {
		color: var(--muted);
		background: none;
		border: 0;
		padding: 0;
		font: inherit;
		font-size: 0.8rem;
		cursor: pointer;
	}
	.actions button:hover {
		color: var(--brand);
		text-decoration: underline;
	}
	.evidence-link {
		font-size: 0.875rem;
		font-weight: 700;
	}
	.review {
		display: grid;
		gap: 3px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
		text-decoration: none;
	}
	.review span {
		color: var(--text);
	}
	aside {
		align-self: start;
		display: grid;
		gap: 8px;
	}
	.brief-status {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0 14px;
	}
	@media (max-width: 767px) {
		.brief,
		.main-column,
		.market-summaries {
			gap: 0.75rem;
		}
		.market-summary {
			padding-block: 9px;
		}
		.review {
			padding-block: 9px;
		}
		.brief-columns.with-learning {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
