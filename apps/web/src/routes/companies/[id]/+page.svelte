<script lang="ts">
	import { insightsFinancialPeriodExpired } from '@trendivis/core';
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import Icon from '$lib/components/Icon.svelte';
	import CompanyLogo from '$lib/insights/CompanyLogo.svelte';
	import AiAnalysisPanel from '$lib/insights/AiAnalysisPanel.svelte';
	import AiRunDetails from '$lib/insights/AiRunDetails.svelte';
	import ChartPopover from '$lib/insights/ChartPopover.svelte';
	import { companyLearningQuery, renewalLesson } from '$lib/insights/learning-explanations.ts';
	import { technicalMetricGuides } from '$lib/insights/technical-metric-guides.ts';
	import StoredCloseChart from '$lib/insights/StoredCloseChart.svelte';
	import IndicatorChart, {
		indicatorLabelForKey,
		indicatorModeForKey,
		type IndicatorKey
	} from '$lib/insights/IndicatorChart.svelte';
	import { mergePriceChartSeries } from '$lib/insights/chart-price-options.ts';
	import type { OhlcPeriod } from '$lib/insights/ohlc-period.ts';
	import type { InsightsMarket } from '@trendivis/contracts';
	import {
		formatChange,
		formatCurrency,
		formatPercent,
		goalNames,
		marketVenueLabel,
		type GoalCheck,
		type InsightCompanyResult,
		type InsightsGoal
	} from '$lib/insights/types.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	type Evidence = {
		evidenceId: string;
		formula?: string;
		period?: string;
		provider?: string;
		observedAt?: string;
	};
	type PriceAnalysisView = NonNullable<Awaited<typeof data.priceAnalysis>>;
	type DetailData = typeof data & {
		locale?: 'ja' | 'en';
		signedIn?: boolean;
		isSaved?: boolean;
		memo?: string;
		version?: number;
		seenSnapshotId?: string | null;
		evidence: Evidence[];
		historyYear?: number;
		historyMonth?: number;
		historyPeriod?: '1m' | '3m' | '6m' | '1y' | 'archive' | 'range';
		historyFrom?: string | null;
		historyTo?: string | null;
		historyBasis?: 'split_adjusted' | 'raw';
		historicalChart?: { session: string; close: number | null; basis?: 'split_adjusted' | 'raw' }[];
		archivedProfile?: boolean;
	};
	const view = $derived(data as DetailData);
	type CompanyActionStatus = {
		saved?: boolean;
		updated?: boolean;
		market?: string;
		instrumentId?: string;
		message?: string;
		memo?: string;
	};
	const actionStatus = $derived(form as unknown as CompanyActionStatus | null);
	const item = $derived(data.company as InsightCompanyResult);
	const company = $derived(item.company);
	const importedProfile = $derived(data.importedProfile);
	const market = $derived(data.market as InsightsMarket);
	const locale = $derived(view.locale ?? 'ja');
	const currency = $derived(importedProfile?.currency ?? (market === 'JP' ? 'JPY' : 'USD'));
	const selectedGoals = $derived((data.filters?.goals ?? []) as InsightsGoal[]);
	const evidence = $derived(view.evidence ?? []);
	const chart = $derived(view.historicalChart ?? company.chart);
	const chartValues = $derived(
		chart.map((point) => point.close).filter((value): value is number => value !== null)
	);
	const chartPoints = $derived(
		chart.flatMap((point) =>
			point.close === null ? [] : [{ session: point.session, close: point.close }]
		)
	);
	const chartSessions = $derived(chart.map(({ session }) => session));
	let detailLevel = $state<'beginner' | 'detail'>('beginner');
	let selectedIndicator = $state<IndicatorKey>('sma20');
	$effect(() => {
		if (data.change) {
			selectedIndicator = data.change.rule.startsWith('RSI') ? 'rsi14' : 'sma20';
			pricePeriod = 'day';
		}
	});
	let priceStyle = $state<'line' | 'candles'>('line');
	let pricePeriod = $state<OhlcPeriod>('day');
	let showVolume = $state(true);
	const availableFrom = $derived(chartPoints[0]?.session ?? null);
	const availableTo = $derived(chartPoints.at(-1)?.session ?? null);
	const missingPrices = $derived(
		Math.max(0, (data.historyExpectedSessions ?? 0) - chartPoints.length)
	);
	const chartLabel = $derived(
		`${chartPoints.length}取引日の${view.historyBasis === 'split_adjusted' ? '株式分割調整後' : '未調整'}終値の推移`
	);
	const historyYear = $derived(view.historyYear ?? Number(data.snapshot.session.slice(0, 4)));
	const historyMonth = $derived(view.historyMonth ?? Number(data.snapshot.session.slice(5, 7)));
	const historyPeriod = $derived(
		view.historyPeriod ??
			((['1m', '3m', '6m', '1y'].includes(page.url.searchParams.get('period') ?? '')
				? page.url.searchParams.get('period')
				: view.archiveRange
					? 'archive'
					: '3m') as '1m' | '3m' | '6m' | '1y' | 'archive')
	);
	function setDetailLevel(level: 'beginner' | 'detail') {
		detailLevel = level;
		try {
			localStorage.setItem('trendivis:analysis-detail-mode', level);
		} catch {
			/* Browser storage may be unavailable. */
		}
	}

	function setHistoryPeriod(year: number, month = historyMonth) {
		const params = new URLSearchParams(page.url.searchParams);
		params.delete('from');
		params.delete('to');
		params.delete('period');
		params.set('year', String(year));
		params.set('month', String(month));
		void goto(resolve(`/companies/${encodeURIComponent(company.id)}?${params}`), {
			keepFocus: true,
			noScroll: true
		});
	}
	function setNamedHistoryPeriod(period: '1m' | '3m' | '6m' | '1y') {
		const params = new URLSearchParams(page.url.searchParams);
		params.delete('from');
		params.delete('to');
		params.delete('year');
		params.delete('month');
		if (period === '3m') params.delete('period');
		else params.set('period', period);
		void goto(resolve(`/companies/${encodeURIComponent(company.id)}?${params}`), {
			keepFocus: true,
			noScroll: true
		});
	}
	function companyAnalysisPath(runId?: string) {
		const params = new URLSearchParams(page.url.searchParams);
		if (runId) params.set('analysis', runId);
		else params.delete('analysis');
		const query = params.size ? `?${params}` : '';
		return `/companies/${encodeURIComponent(company.id)}${query}#ai-analysis` as const;
	}
	const revenueGrowth = $derived(
		company.revenue !== null && company.previousRevenue !== null && company.previousRevenue > 0
			? (company.revenue - company.previousRevenue) / company.previousRevenue
			: null
	);
	const profitGrowth = $derived(
		company.operatingProfit !== null &&
			company.previousOperatingProfit !== null &&
			company.previousOperatingProfit > 0
			? (company.operatingProfit - company.previousOperatingProfit) /
					company.previousOperatingProfit
			: null
	);
	const currentMargin = $derived(
		company.revenue !== null && company.revenue > 0 && company.operatingProfit !== null
			? company.operatingProfit / company.revenue
			: null
	);
	const previousMargin = $derived(
		company.previousRevenue !== null &&
			company.previousRevenue > 0 &&
			company.previousOperatingProfit !== null
			? company.previousOperatingProfit / company.previousRevenue
			: null
	);
	const financialDataFresh = $derived.by(() => {
		const period = company.financialPeriod;
		if (!period || !/^\d{4}-\d{2}-\d{2}$/.test(period)) return false;
		return !insightsFinancialPeriodExpired(data.snapshot.session, period);
	});
	const hasRevenueComparison = $derived(financialDataFresh && revenueGrowth !== null);
	const hasProfitComparison = $derived(financialDataFresh && profitGrowth !== null);
	const hasMarginComparison = $derived(
		financialDataFresh && previousMargin !== null && currentMargin !== null
	);
	const hasFinancialComparisons = $derived(
		hasRevenueComparison || hasProfitComparison || hasMarginComparison
	);
	const hasEvidencePanel = $derived(
		selectedGoals.length > 0 || (financialDataFresh && profitGrowth !== null && profitGrowth < 0)
	);
	const hasPriceMetrics = $derived(
		company.close !== null || item.nativeCost !== null || item.trailingYield !== null
	);
	const returnTo = $derived(page.url.searchParams.get('returnTo'));
	const backHref = $derived(
		importedProfile
			? resolve(
					market === 'US' && importedProfile.asset === 'etf'
						? '/market-data?source=us-etf'
						: '/market-data'
				)
			: returnTo
				? resolveReturnTo(returnTo)
				: buildDiscoverHref()
	);
	const guideSource = $derived(companyLearningQuery(company.id, market, page.url.searchParams));
	function technicalMetrics(analysis: PriceAnalysisView) {
		const basics = [
			{ key: 'sma20', label: 'SMA 20', kind: 'price' },
			{ key: 'sma50', label: 'SMA 50', kind: 'price' },
			{ key: 'sma200', label: 'SMA 200', kind: 'price' },
			{ key: 'rsi14', label: 'RSI 14', kind: 'number' },
			{ key: 'macd', label: 'MACD', kind: 'price' },
			{ key: 'macdSignal', label: 'MACDシグナル', kind: 'price' },
			{ key: 'macdHistogram', label: 'MACDヒストグラム', kind: 'price' }
		] as const;
		const details = [
			{ key: 'ema12', label: '指数移動平均（12日）', kind: 'price' },
			{ key: 'ema26', label: '指数移動平均（26日）', kind: 'price' },
			{ key: 'bbUpper', label: 'ボリンジャーバンド上限', kind: 'price' },
			{ key: 'bbLower', label: 'ボリンジャーバンド下限', kind: 'price' },
			{ key: 'atr14', label: '平均的な値幅（ATR 14日）', kind: 'price' },
			{ key: 'adx14', label: 'トレンドの強さ（ADX 14日）', kind: 'number' },
			{ key: 'rvol20', label: '前20日平均に対する出来高', kind: 'multiple' },
			{ key: 'sma20DeviationPct', label: '20日平均からの乖離', kind: 'percent' },
			{ key: 'high52w', label: '52週高値', kind: 'price' },
			{ key: 'low52w', label: '52週安値', kind: 'price' },
			{ key: 'high52wDeviationPct', label: '52週高値からの乖離', kind: 'percent' },
			{ key: 'low52wDeviationPct', label: '52週安値からの乖離', kind: 'percent' },
			{ key: 'return21dPct', label: '直近21取引日の騰落率', kind: 'percent' },
			{ key: 'return63dPct', label: '直近63取引日の騰落率', kind: 'percent' },
			{ key: 'return126dPct', label: '直近126取引日の騰落率', kind: 'percent' },
			{ key: 'return252dPct', label: '直近252取引日の騰落率', kind: 'percent' },
			{ key: 'volatility20dPct', label: '値動きの大きさ（20日・年率）', kind: 'percent' }
		] as const;
		const rows = detailLevel === 'detail' ? [...basics, ...details] : basics;
		return rows.flatMap(({ key, label, kind }) => {
			const indicator = analysis.indicators[key];
			return indicator ? [{ key, label, kind, ...indicator }] : [];
		});
	}

	function formatTechnical(value: number, kind: 'price' | 'number' | 'percent' | 'multiple') {
		if (kind === 'price') return formatCurrency(value, currency);
		const formatted = new Intl.NumberFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
			maximumFractionDigits: 2
		}).format(value);
		return formatted + (kind === 'percent' ? '%' : kind === 'multiple' ? '倍' : '');
	}

	function resolveReturnTo(value: string) {
		try {
			const parsed = new URL(value, 'https://trendivis.local');
			if (parsed.origin !== 'https://trendivis.local') return buildDiscoverHref();
			const base =
				parsed.pathname === '/saved'
					? resolve('/saved')
					: parsed.pathname === '/today'
						? resolve('/today')
						: parsed.pathname === '/review'
							? resolve('/review')
							: parsed.pathname === '/discover'
								? resolve('/discover')
								: null;
			return base ? `${base}${parsed.search}${parsed.hash}` : buildDiscoverHref();
		} catch {
			return buildDiscoverHref();
		}
	}

	function buildDiscoverHref() {
		const params = new URLSearchParams({ market });
		for (const goal of selectedGoals) params.append('goals', goal);
		if (data.filters?.q) params.set('q', data.filters.q);
		if (data.filters?.budgetYen !== undefined)
			params.set('budgetYen', String(data.filters.budgetYen));
		if (data.filters?.budgetUsd !== undefined)
			params.set('budgetUsd', String(data.filters.budgetUsd));
		if (data.filters?.sort) params.set('sort', data.filters.sort);
		if (data.filters?.sector) params.set('sector', data.filters.sector);
		if (data.filters?.venue) params.set('venue', data.filters.venue);
		return `${resolve('/discover')}?${params.toString()}`;
	}

	function evidenceFor(check: GoalCheck) {
		return evidence.find((entry) => entry.evidenceId === check.evidenceId);
	}

	function formatEvidenceValue(value: number | null, goal: InsightsGoal, reason?: string | null) {
		if (value === null) {
			return (
				(
					{
						price_missing: '終値が未取得です',
						dividend_missing: '配当情報が未取得です',
						financial_comparison_unavailable: '比較できる通期決算がありません',
						fx_stale: '為替の基準日が古いため円換算を保留しています',
						fx_missing: '為替が未取得です',
						financial_sector: '金融業は初期条件の対象外です',
						equity_missing: '自己資本比率が未取得です',
						peer_equity_unavailable: '比較できる同業企業が不足しています',
						per_unavailable: '実績PERが取得できません',
						peer_per_unavailable: '比較できる同業企業が不足しています',
						adjusted_history_incomplete: '調整済み株価の履歴が不足しています'
					} as Record<string, string>
				)[reason ?? ''] ?? '入力情報が不足しています'
			);
		}
		if (goal === 'B') {
			const checkCurrency =
				market === 'US' && data.filters?.budgetUsd !== undefined ? 'USD' : 'JPY';
			return formatCurrency(value, checkCurrency);
		}
		if (goal === 'V') return `${value.toFixed(1)}倍`;
		if (goal === 'T') return formatCurrency(value, currency);
		return formatPercent(value, locale === 'ja' ? 'ja-JP' : 'en-US');
	}

	function markSeen() {
		const formElement = document.querySelector<HTMLFormElement>('#seen-form');
		formElement?.requestSubmit();
	}

	onMount(() => {
		if (view.isSaved && view.seenSnapshotId !== item.snapshotId) markSeen();
		try {
			if (localStorage.getItem('trendivis:analysis-detail-mode') === 'detail')
				detailLevel = 'detail';
		} catch {
			/* Browser storage may be unavailable. */
		}
	});
</script>

<svelte:head><title>{company.name} · Trendivis</title></svelte:head>

<div class="company-page">
	<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
	<a class="back-link" href={backHref}>{importedProfile ? '← 市場データ一覧' : '← 会社を探す'}</a>
	<header class="company-heading research-page-header">
		<div class="company-identity">
			<CompanyLogo
				market={item.market}
				ticker={company.code}
				name={company.name}
				domain={company.officialDomain}
				size={64}
			/>
			<div class="identity">
				<p class="eyebrow">
					{market === 'JP' ? '日本市場' : '米国市場'} ·
					{importedProfile?.asset === 'etf' ? 'ETF' : marketVenueLabel(market, company.venue)}
				</p>
				<h1>{company.name}</h1>
				<p class="ticker">
					{company.code}
					{#if company.sectorName}<span>·</span> {company.sectorName}{/if}
				</p>
				{#if view.archivedProfile}<p class="archive-label">
						過去の企業情報 · 集計日 {data.snapshot.session}
					</p>{/if}
			</div>
		</div>
		{#if !importedProfile}<div class="heading-actions research-page-actions">
				{#if view.isSaved}<a class="button primary" href={resolve('/saved')}>保存済み</a
					>{:else}<form method="POST" action="?/save" use:enhance>
						<input type="hidden" name="market" value={market} /><input
							type="hidden"
							name="instrumentId"
							value={company.id}
						/><input type="hidden" name="snapshotId" value={item.snapshotId} />
						{#each selectedGoals as goal (goal)}<input
								type="hidden"
								name="goals"
								value={goal}
							/>{/each}
						<input type="hidden" name="budgetYen" value={data.filters?.budgetYen ?? ''} /><input
							type="hidden"
							name="budgetUsd"
							value={data.filters?.budgetUsd ?? ''}
						/>
						<button class="button primary" type="submit">＋ 気になる</button>
					</form>{/if}
				{#if actionStatus?.market === market && actionStatus.instrumentId === company.id}
					{#if actionStatus.saved}<p class="save-feedback positive" role="status">
							気になる会社に保存しました。
						</p>{:else if actionStatus.message && actionStatus.updated !== false}<p
							class="save-feedback warning"
							role="alert"
						>
							{actionStatus.message}
						</p>{/if}
				{/if}
			</div>{/if}
	</header>

	<section class="analysis-mode" aria-label="分析の表示レベル">
		<div class="detail-toggle" role="group" aria-label="株価チャートの表示モード">
			<button
				type="button"
				aria-pressed={detailLevel === 'beginner'}
				onclick={() => setDetailLevel('beginner')}>やさしく</button
			>
			<button
				type="button"
				aria-pressed={detailLevel === 'detail'}
				onclick={() => setDetailLevel('detail')}>詳しく</button
			>
		</div>
		<p class="muted">
			{detailLevel === 'beginner'
				? 'チャートと指標を要点にしぼって表示します。'
				: 'チャートと指標の詳しい数値・過去期間を表示します。'}
		</p>
	</section>

	{#if hasPriceMetrics}<div class="company-meta">
			{#if company.close !== null}<div class="price-summary">
					<span>直近の終値</span><strong
						>{formatCurrency(company.close, currency, market === 'JP' ? 'ja-JP' : 'en-US')}</strong
					><small
						>{data.snapshot.session}{#if item.change !== null}
							· {formatChange(item.change)} 前日比{/if}</small
					>
				</div>{/if}
			{#if !importedProfile && item.nativeCost !== null}<div>
					<span>{market === 'JP' ? '100株の購入目安' : '1株の購入目安'}</span><b
						>{formatCurrency(item.nativeCost, currency, market === 'JP' ? 'ja-JP' : 'en-US')}
						<small>{market === 'JP' ? '100株' : '1株'}</small></b
					>{#if market === 'US' && item.costYen !== null && data.snapshot.fx}<small
							>{formatCurrency(item.costYen, 'JPY')} · 1 USD = {formatCurrency(
								data.snapshot.fx.rate,
								'JPY'
							)}（{data.snapshot.fx.date}）</small
						>{/if}
				</div>{/if}
			{#if item.trailingYield !== null}<div>
					<span>実績配当利回り</span><b
						>{formatPercent(item.trailingYield, locale === 'ja' ? 'ja-JP' : 'en-US')}</b
					><small>{market === 'JP' ? '前期の1株配当' : '直近12か月の権利落ち分'}</small>
				</div>{/if}
		</div>{/if}

	<div class="company-grid">
		<div class="company-content">
			<section id="price-analysis" class="price-history" aria-labelledby="history-heading">
				{#if data.change}
					{@const change = data.change}
					<div class="renewal-evidence">
						<p class="muted">日足の判定 · {change.source} · {change.session}</p>
						<h2>{change.title}</h2>
						<table>
							<thead
								><tr
									><th scope="col">比較日</th><th scope="col">観測値</th><th scope="col"
										>判定基準</th
									></tr
								></thead
							>
							<tbody>
								<tr
									><th scope="row">{change.previousSession}</th><td
										>{change.previous.toLocaleString('ja-JP', { maximumFractionDigits: 3 })}</td
									><td
										>{change.previousThreshold.toLocaleString('ja-JP', {
											maximumFractionDigits: 3
										})}</td
									></tr
								>
								<tr
									><th scope="row">{change.session}</th><td
										>{change.current.toLocaleString('ja-JP', { maximumFractionDigits: 3 })}</td
									><td>{change.threshold.toLocaleString('ja-JP', { maximumFractionDigits: 3 })}</td
									></tr
								>
							</tbody>
						</table>
						<p>{change.question}</p>
						<p>
							<a href={resolve(`/learn${guideSource}#${renewalLesson(change.rule)}`)}
								>この指標の読み方</a
							>
							·
							<a
								href={resolve(
									`/compare?symbols=${encodeURIComponent(change.market + ':' + change.symbol)}`
								)}>銘柄比較に追加</a
							>
						</p>
						<form
							class="research-filter-controls"
							method="POST"
							action={resolve('/review?/observe')}
						>
							<input type="hidden" name="eventId" value={change.id} />
							<input type="hidden" name="clientRequestId" value={change.id} />
							<button class="button primary" name="horizon-5" value="on">5取引日後に振り返る</button
							>
						</form>
						<details class="observe-options">
							<summary>この動きを追う条件を選ぶ</summary>
							<form
								class="research-filter-controls"
								method="POST"
								action={resolve('/review?/observe')}
							>
								<input type="hidden" name="eventId" value={change.id} />
								<input type="hidden" name="clientRequestId" value={`event-${change.id}`} />
								<fieldset>
									<legend>期限</legend>
									<label><input type="checkbox" name="horizon-1" /> 1取引日</label>
									<label><input type="checkbox" name="horizon-5" checked /> 5取引日</label>
									<label><input type="checkbox" name="horizon-20" /> 20取引日</label>
								</fieldset>
								<label
									>開始日 <select name="anchor">
										<option value="current">最新の確定日</option>
										<option value="event">出来事の日 {change.session}</option>
									</select></label
								>
								<label>メモ <input name="note" maxlength="1000" /></label>
								<button class="button">観察を保存</button>
							</form>
						</details>
					</div>
				{/if}
				<div class="section-title">
					<h2 class="research-section-title" id="history-heading">株価の推移</h2>
					<span
						>{historyPeriod === 'range'
							? `${data.historyFrom}〜${data.historyTo}`
							: historyPeriod === 'archive'
								? `${historyYear}年${historyMonth}月`
								: historyPeriod === '1y'
									? '直近1年'
									: historyPeriod === '6m'
										? '直近6か月'
										: historyPeriod === '1m'
											? '直近1か月'
											: '直近3か月'}</span
					>
				</div>
				<p class="muted mode-help">指標は過去の価格を整理する道具で、将来を保証しません。</p>
				<div class="history-ranges" role="group" aria-label="価格の表示期間">
					{#each [{ period: '1m', label: '1か月' }, { period: '3m', label: '3か月' }, { period: '6m', label: '6か月' }, { period: '1y', label: '1年' }] as option (option.period)}
						<button
							type="button"
							aria-pressed={historyPeriod === option.period}
							onclick={() => setNamedHistoryPeriod(option.period as '1m' | '3m' | '6m' | '1y')}
							>{option.label}</button
						>
					{/each}
				</div>
				{#if detailLevel === 'detail'}
					<div class="chart-periods" aria-label="過去の表示期間">
						<strong class="archive-heading">年・月を指定</strong>
						<label class="history-month"
							>月別に見る
							<select
								aria-label="月別に表示する月"
								value={historyPeriod === 'archive' ? historyMonth : ''}
								onchange={(event) =>
									setHistoryPeriod(historyYear, Number(event.currentTarget.value))}
							>
								<option value="" disabled>月を選択</option>
								{#each Array.from({ length: historyYear === Number(data.snapshot.session.slice(0, 4)) ? Number(data.snapshot.session.slice(5, 7)) : 12 }, (_, index) => index + 1) as month (month)}
									<option value={month}>{month}月</option>
								{/each}
							</select>
						</label>
						<button
							type="button"
							disabled={historyYear >= Number(data.snapshot.session.slice(0, 4))}
							onclick={() => setHistoryPeriod(historyYear + 1)}>次の年</button
						>
						{#each [0, 1, 3, 5, 10] as offset (offset)}
							{@const year = Number(data.snapshot.session.slice(0, 4)) - offset}
							<button
								type="button"
								aria-pressed={historyPeriod === 'archive' && historyYear === year}
								onclick={() => setHistoryPeriod(year)}
								>{offset === 0 ? '今年' : `${offset}年前`}</button
							>
						{/each}
						<button
							type="button"
							disabled={historyYear <= 2000}
							onclick={() => setHistoryPeriod(historyYear - 1)}>前の年</button
						>
					</div>
				{:else if historyPeriod === 'archive'}
					<p class="muted archive-current" role="status">
						過去の{historyYear}年{historyMonth}月を表示中です。詳しくに切り替えると、年・月を変更できます。
						<button type="button" onclick={() => setNamedHistoryPeriod('1y')}>直近1年に戻す</button>
					</p>
				{/if}
				{#if historyPeriod === '1y' || historyPeriod === 'range'}
					<p class="history-coverage" aria-live="polite">
						{#if chartPoints.length}
							確認できた終値 {chartPoints.length.toLocaleString()}取引日 · {availableFrom}〜{availableTo}
							{#if data.historyExpectedSessions !== null}
								（取引日カレンダー {data.historyExpectedSessions.toLocaleString()}日中、価格未取得 {missingPrices.toLocaleString()}日）
							{/if}
						{:else}
							この期間に保存済みの終値はありません。{view.historyFrom ??
								'開始日不明'}〜{view.historyTo ?? '終了日不明'}
						{/if}
					</p>
				{/if}
				<p class="muted">
					{view.historyBasis === 'split_adjusted' ? '株式分割調整後の終値' : '未調整の終値'}
				</p>
				{#if view.mode === 'private'}
					<details class="stored-market-data" id="stored-market-data">
						<summary>表示中の保存データ</summary>
						<dl>
							<div>
								<dt>データ提供元</dt>
								<dd>{market === 'JP' ? 'J-Quants' : 'EODHD'}</dd>
							</div>
							<div>
								<dt>保存済みの終値</dt>
								<dd>{chartPoints.length.toLocaleString('ja-JP')} 取引日</dd>
							</div>
							{#if availableFrom && availableTo}
								<div>
									<dt>終値を確認できた期間</dt>
									<dd>{availableFrom}〜{availableTo}</dd>
								</div>
							{/if}
							<div>
								<dt>{importedProfile ? '最新の保存取引日' : '銘柄情報の基準日'}</dt>
								<dd><time datetime={data.snapshot.session}>{data.snapshot.session}</time></dd>
							</div>
						</dl>
					</details>
				{/if}
				{#if chartValues.length > 1}
					<ChartPopover id="price-chart-guide" label="チャートの読み方">
						<p>
							横軸は取引日、縦軸は株価です。線やローソク足に触れると、その日の価格と選択中の指標を確認できます。
						</p>
						<p>
							折れ線は終値の推移です。ローソク足は始値・高値・安値・終値を示します。出来高は、その期間に取引された株数です。
						</p>
						<p>
							キーボードでは、チャートの下にある日付スライダーを動かして日付と価格を確認できます。
						</p>
						<p>株式分割調整後の終値は、分割の前後を同じ株数の基準にそろえています。</p>
					</ChartPopover>
					{#await data.priceAnalysis}
						<div class="chart-visual">
							<StoredCloseChart
								focusSession={data.change?.session}
								points={chartPoints}
								sessions={chartSessions}
								{currency}
								{locale}
								label={chartLabel}
							/>
						</div>
					{:then analysis}
						{@const series = analysis?.series ?? []}
						{@const verifiedTimeline = analysis?.timeline?.length ? analysis.timeline : null}
						{@const timeline = verifiedTimeline ?? chartSessions}
						{@const sessions = new Set(timeline)}
						{@const chartPeriod = verifiedTimeline ? pricePeriod : 'day'}
						{@const periodLabel =
							chartPeriod === 'week' ? '週足' : chartPeriod === 'month' ? '月足' : '日足'}
						{@const matchingBasis = analysis?.basis === (view.historyBasis ?? 'split_adjusted')}
						{@const alignedSeries = series.filter((point) => sessions.has(point.session))}
						{@const merged = mergePriceChartSeries({
							prices: chartPoints,
							timeline,
							technical: series,
							period: chartPeriod,
							indicator: alignedSeries.map((point) => ({
								session: point.session,
								value: point[selectedIndicator]
							}))
						})}
						{@const usableCandles = matchingBasis && merged.candles.length > 0}
						{@const usableVolumes = matchingBasis && merged.volumes.length > 0}
						{@const effectivePriceStyle = usableCandles ? priceStyle : 'line'}
						{#if matchingBasis && chartPoints.length > 1}
							<IndicatorChart
								points={alignedSeries}
								{currency}
								{locale}
								detailed={detailLevel === 'detail'}
								bind:selected={selectedIndicator}
							/>
						{:else if analysis && !matchingBasis}
							<p class="muted">
								価格の調整基準が異なるため、このチャートには指標を重ねて表示できません。
							</p>
						{/if}
						{@const hasIndicator = merged.indicator.some(({ value }) => value !== null)}
						{@const indicator =
							matchingBasis && hasIndicator
								? {
										label: indicatorLabelForKey(selectedIndicator),
										mode: indicatorModeForKey(selectedIndicator),
										points: merged.indicator
									}
								: undefined}
						{#if matchingBasis && chartPoints.length > 1 && !hasIndicator}
							<p class="muted" role="status">この期間に表示できる値がありません。</p>
						{/if}
						<div class="chart-controls" aria-label="チャート表示設定">
							<div class="chart-control-group" role="group" aria-label="チャート形式">
								<button
									type="button"
									aria-pressed={effectivePriceStyle === 'line'}
									onclick={() => (priceStyle = 'line')}>折れ線</button
								>
								<button
									type="button"
									aria-pressed={effectivePriceStyle === 'candles'}
									disabled={!usableCandles}
									onclick={() => (priceStyle = 'candles')}>ローソク足</button
								>
							</div>
							<div class="chart-control-group" role="group" aria-label="足の期間">
								{#each [{ period: 'day', label: '日足' }, { period: 'week', label: '週足' }, { period: 'month', label: '月足' }] as option (option.period)}
									<button
										type="button"
										aria-pressed={chartPeriod === option.period}
										disabled={option.period !== 'day' && !verifiedTimeline}
										onclick={() => (pricePeriod = option.period as OhlcPeriod)}
										>{option.label}</button
									>
								{/each}
							</div>
							{#if usableVolumes}<label class="volume-toggle"
									><input type="checkbox" bind:checked={showVolume} /> 出来高</label
								>{/if}
						</div>
						{#if priceStyle === 'candles' && !usableCandles}
							<p class="muted">
								この期間は始値・高値・安値・終値が揃っていないため、折れ線を表示しています。
							</p>
						{/if}
						{#if chartPeriod !== 'day' && indicator}
							<p class="muted">指標には各期間の最終取引日の日足指標を使います。</p>
						{/if}
						<div class="chart-visual">
							<StoredCloseChart
								focusSession={data.change?.session}
								points={merged.points}
								sessions={merged.sessions}
								{currency}
								{locale}
								label={effectivePriceStyle === 'candles'
									? `${periodLabel}のローソク足`
									: chartPeriod === 'day'
										? chartLabel
										: `${periodLabel}の終値の推移`}
								{indicator}
								candles={matchingBasis ? merged.candles : []}
								volumes={usableVolumes && showVolume ? merged.volumes : []}
								priceStyle={effectivePriceStyle}
								periodLabel={chartPeriod === 'day' ? undefined : periodLabel}
							/>
						</div>
					{:catch}
						<div class="chart-visual">
							<StoredCloseChart
								focusSession={data.change?.session}
								points={chartPoints}
								sessions={chartSessions}
								{currency}
								{locale}
								label={chartLabel}
							/>
						</div>
					{/await}
					<div class="chart-labels">
						<span>{chart[0]?.session ?? ''}</span><span>{chart.at(-1)?.session ?? ''}</span>
					</div>
					<ul class="chart-readout">
						{#each chart
							.filter((point) => point.close !== null)
							.slice(-5) as point (point.session)}<li>
								<time>{point.session}</time><b>{formatCurrency(point.close, currency)}</b>
							</li>{/each}
					</ul>
					{#if data.benchmarkComparison}
						<section class="benchmark-comparison" aria-label="指数との相対パフォーマンス">
							<h3>{data.benchmarkComparison.name}との比較</h3>
							<p>{data.benchmarkComparison.from}から{data.benchmarkComparison.to}まで</p>
							<dl>
								<div>
									<dt>この銘柄</dt>
									<dd>
										{formatPercent(
											data.benchmarkComparison.stockReturn,
											locale === 'ja' ? 'ja-JP' : 'en-US'
										)}
									</dd>
								</div>
								<div>
									<dt>{data.benchmarkComparison.name}</dt>
									<dd>
										{formatPercent(
											data.benchmarkComparison.benchmarkReturn,
											locale === 'ja' ? 'ja-JP' : 'en-US'
										)}
									</dd>
								</div>
								<div>
									<dt>差</dt>
									<dd>
										{formatPercent(
											data.benchmarkComparison.difference,
											locale === 'ja' ? 'ja-JP' : 'en-US'
										)}
									</dd>
								</div>
							</dl>
							<p class="muted">
								両方の保存終値がある共通期間で比較しています。相対成績は将来を示すものではありません。
							</p>
						</section>
					{/if}
				{:else}<p class="muted">
						{chartValues.length === 1
							? '比較できる価格履歴は1取引日のみです。'
							: 'この期間の価格履歴はまだありません。'}
					</p>{/if}
			</section>
			{#if data.news}
				{#await data.news then articles}
					<section class="renewal-news">
						<h2 class="research-section-title">同じ時期に報じられたこと</h2>
						{#each articles as article (article.id)}
							<p>
								<!-- eslint-disable-next-line svelte/no-navigation-without-resolve --><a
									href={article.url}
									rel="noopener noreferrer">{article.title}</a
								><br />
								<small
									>{article.source} · {new Date(article.publishedAt).toLocaleString('ja-JP', {
										timeZone: 'Asia/Tokyo'
									})} JST
									{article.afterClose
										? ' · 引け後'
										: article.availableAtDecision
											? ''
											: ' · 後日取り込み'}
								</small>
							</p>
						{:else}<p>保存済みの関連記事はありません。</p>{/each}
					</section>
				{/await}
			{/if}
			{#if view.isSaved}
				<section class="watch-next panel" aria-labelledby="memo-heading">
					<div>
						<h2 class="research-section-title" id="memo-heading">この銘柄のメモ</h2>
						<p class="muted">次に確認したいことを書き留めておけます。</p>
					</div>
					<form
						class="research-filter-controls"
						id="memo-form"
						method="POST"
						action="?/updateMemo"
						use:enhance
					>
						<input type="hidden" name="market" value={market} />
						<input type="hidden" name="instrumentId" value={company.id} />
						<input type="hidden" name="version" value={view.version ?? ''} />
						<label for="memo">メモ</label>
						<textarea
							id="memo"
							name="memo"
							maxlength="500"
							placeholder="例: 次の決算で確認したいこと"
							>{actionStatus?.updated === false
								? (actionStatus.memo ?? view.memo ?? '')
								: (view.memo ?? '')}</textarea
						>
						<div class="memo-actions">
							{#if actionStatus?.updated}
								<p class="positive" role="status">メモを保存しました。</p>
							{:else if actionStatus?.updated === false && actionStatus.message}
								<p class="warning" role="alert">{actionStatus.message}</p>
							{/if}
							<button class="button primary" type="submit">メモを保存</button>
						</div>
					</form>
				</section>
			{/if}
			{#if view.mode === 'private' && !importedProfile}
				<div id="ai-analysis">
					{#if data.aiRun}
						<a class="current-analysis-link" href={resolve(companyAnalysisPath())}
							>最新データのAI分析へ戻る</a
						>
						<AiRunDetails data={data.aiRun} embedded />
					{:else}
						{#if data.aiRunRequested}
							<p class="muted" role="status">
								この銘柄の指定された分析結果を表示できませんでした。
							</p>
						{/if}
						<AiAnalysisPanel
							kind="instrument"
							{market}
							subjects={[company.id]}
							title="この銘柄のAI分析"
							onSelectIndicator={(key) => (selectedIndicator = key)}
							runDetailPath={companyAnalysisPath}
						/>
					{/if}
				</div>
			{/if}
			{#await data.priceAnalysis then analysis}
				{#if analysis}
					{@const metrics = technicalMetrics(analysis)}
					{#if metrics.length && chartPoints.length}
						<section class="technical-analysis" aria-labelledby="technical-heading">
							<div class="section-title">
								<h2 class="research-section-title" id="technical-heading">テクニカル指標</h2>
							</div>
							<p class="technical-basis">
								最新の終値 {analysis.asOf} ·
								{analysis.basis === 'split_adjusted' ? '株式分割調整後' : '未調整'}
							</p>
							<div class="technical-metrics">
								{#each metrics as metric (metric.key)}
									{@const guide = technicalMetricGuides[metric.key]}
									<div class="technical-metric">
										<div class="technical-metric-heading">
											<span>{metric.label}</span>
											<ChartPopover
												id={`technical-guide-${metric.key}`}
												label={`${metric.label}の解説`}
												iconOnly
											>
												<p>{guide.meaning}</p>
												<p><b>見方</b> {guide.reading}</p>
												<p>
													<b>表示値</b>
													{formatTechnical(metric.value, metric.kind)}
													· <time datetime={metric.session}>{metric.session}</time>
												</p>
												{#if 'lesson' in guide}
													<a href={resolve(`/learn${guideSource}#${guide.lesson}`)}
														>くわしい解説を見る →</a
													>
												{/if}
											</ChartPopover>
										</div>
										<strong>{formatTechnical(metric.value, metric.kind)}</strong>
										{#if metric.session !== analysis.asOf}<span>{metric.session} 時点</span>{/if}
									</div>
								{/each}
							</div>
						</section>
					{/if}
				{/if}
			{/await}
			{#if hasFinancialComparisons}<section class="financials" aria-labelledby="financials-heading">
					<div class="section-title">
						<h2 class="research-section-title" id="financials-heading">利益はどう変わった？</h2>
					</div>
					<div class="metric-table">
						<div class="metric-header">
							<span>通期実績</span><span>前期</span><span>直近</span><span>変化</span>
						</div>
						{#if hasRevenueComparison}<div>
								<b>売上高</b><span
									>{company.previousRevenue === null
										? '未取得'
										: formatCurrency(
												company.previousRevenue,
												currency,
												locale === 'ja' ? 'ja-JP' : 'en-US'
											)}</span
								><span
									>{formatCurrency(
										company.revenue,
										currency,
										locale === 'ja' ? 'ja-JP' : 'en-US'
									)}</span
								><strong>{formatChange(revenueGrowth)}</strong>
							</div>{/if}
						{#if hasProfitComparison}<div>
								<b>営業利益</b><span
									>{company.previousOperatingProfit === null
										? '未取得'
										: formatCurrency(
												company.previousOperatingProfit,
												currency,
												locale === 'ja' ? 'ja-JP' : 'en-US'
											)}</span
								><span
									>{formatCurrency(
										company.operatingProfit,
										currency,
										locale === 'ja' ? 'ja-JP' : 'en-US'
									)}</span
								><strong>{formatChange(profitGrowth)}</strong>
							</div>{/if}
						{#if hasMarginComparison}<div>
								<b>営業利益率</b><span
									>{previousMargin === null
										? '未取得'
										: formatPercent(previousMargin, locale === 'ja' ? 'ja-JP' : 'en-US')}</span
								><span
									>{currentMargin === null
										? '未取得'
										: formatPercent(currentMargin, locale === 'ja' ? 'ja-JP' : 'en-US')}</span
								><strong
									>{currentMargin !== null && previousMargin !== null
										? formatChange(currentMargin - previousMargin)
										: '比較できません'}</strong
								>
							</div>{/if}
					</div>
				</section>{/if}
		</div>

		{#if hasEvidencePanel}<aside class="evidence-panel">
				{#if selectedGoals.length}
					<section aria-labelledby="reason-heading">
						<div class="section-title">
							<h2 class="research-section-title" id="reason-heading">条件に合った理由</h2>
						</div>
						{#if selectedGoals.length}
							<ul class="checks">
								{#each item.checks as check (check.goal)}
									{@const checkEvidence = evidenceFor(check)}
									<li>
										<div>
											<b>{goalNames[check.goal]}</b><span
												class:positive={check.state === 'match'}
												class:warning={check.state === 'unknown'}
												>{check.state === 'match'
													? '該当'
													: check.state === 'excluded'
														? '条件外'
														: '判定できず'}</span
											>
										</div>
										<p>
											{formatEvidenceValue(check.value, check.goal, check.reason)} · 基準 {formatEvidenceValue(
												check.threshold,
												check.goal
											)}
										</p>
										{#if checkEvidence}<details>
												<summary>計算根拠</summary>
												<p>{checkEvidence.formula}</p>
												<dl>
													<dt>期間</dt>
													<dd>{checkEvidence.period}</dd>
													<dt>提供元</dt>
													<dd>{checkEvidence.provider}</dd>
													<dt>取得時刻</dt>
													<dd>{checkEvidence.observedAt}</dd>
												</dl>
											</details>{/if}
									</li>
								{/each}
							</ul>
						{/if}
					</section>
				{/if}
				{#if financialDataFresh && profitGrowth !== null && profitGrowth < 0}
					<section class="caution-panel" aria-labelledby="caution-heading">
						<div class="caution-label"><Icon name="trend" size={17} /> ここに注目</div>
						<h2 class="research-section-title" id="caution-heading">
							{(revenueGrowth ?? 0) > 0 ? '増収・営業減益' : '営業利益が減少'}
						</h2>
						<p>
							{#if previousMargin !== null && currentMargin !== null && currentMargin < previousMargin}
								営業利益率は {formatPercent(previousMargin)} から {formatPercent(currentMargin)} に下がりました。
							{:else}
								営業利益は前期比 {formatChange(profitGrowth)} でした。
							{/if}
						</p>
					</section>
				{/if}
			</aside>{/if}
	</div>

	<form id="seen-form" method="POST" action="?/seen" use:enhance hidden>
		<input name="market" value={market} /><input name="instrumentId" value={company.id} /><input
			name="snapshotId"
			value={item.snapshotId}
		/>
	</form>
	{#if view.isSaved}<button
			class="seen-button"
			type="button"
			onclick={markSeen}
			disabled={view.seenSnapshotId === item.snapshotId}
			>{view.seenSnapshotId === item.snapshotId
				? '保存内容を確認済み'
				: '保存内容を確認済みにする'}</button
		>{/if}
</div>

<style>
	.observe-options form {
		display: grid;
		gap: 8px;
		justify-items: start;
		margin-top: 8px;
	}
	.observe-options fieldset {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		border: 0;
		padding: 0;
	}

	.renewal-evidence {
		display: grid;
		gap: 9px;
		border-bottom: 1px solid var(--border);
		padding-bottom: 16px;
		margin-bottom: 18px;
	}
	.renewal-evidence h2,
	.renewal-evidence p {
		margin: 0;
	}
	.renewal-evidence table {
		width: max-content;
		max-width: 100%;
		font-variant-numeric: tabular-nums;
	}
	.renewal-evidence th,
	.renewal-evidence td {
		text-align: left;
		padding: 4px 12px 4px 0;
	}

	.company-page {
		max-width: var(--page-max-width, 1490px);
		margin-inline: auto;
		color: var(--text);
	}
	.back-link {
		display: inline-flex;
		min-height: 42px;
		align-items: center;
		gap: 8px;
		color: var(--brand);
		font-size: 13px;
		font-weight: 650;
	}
	.back-link:hover {
		color: var(--brand);
	}
	.eyebrow {
		color: var(--muted);
		font: 650 10px/1.4 var(--mono);
		letter-spacing: 0.12em;
	}
	.company-heading {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 18px;
		margin: 8px 0 22px;
	}
	.company-identity {
		display: flex;
		align-items: center;
		gap: 16px;
		min-width: 0;
	}
	h1 {
		margin-top: 7px;
	}
	.heading-actions {
		display: grid;
		justify-items: end;
		gap: 6px;
		flex: 0 0 auto;
	}
	.heading-actions form {
		margin: 0;
	}
	.save-feedback {
		max-width: 100%;
		margin: 0;
		font-size: 12px;
		line-height: 1.4;
		text-align: right;
		overflow-wrap: anywhere;
	}
	.save-feedback.warning {
		color: var(--negative);
	}
	.ticker {
		margin-top: 9px;
		color: var(--muted);
	}
	.archive-label {
		margin-top: 5px;
		color: var(--warning);
		font-size: 11px;
		font-weight: 650;
	}
	.ticker span {
		padding-inline: 5px;
	}
	.price-summary {
		display: grid;
		gap: 3px;
	}
	.price-summary strong {
		font: 700 clamp(22px, 3vw, 30px)/1.1 var(--mono);
		letter-spacing: -0.04em;
	}
	.price-summary span {
		font-size: 11px;
		font-weight: 600;
	}
	.price-summary small {
		color: var(--muted);
	}
	.positive {
		color: var(--positive);
	}
	.warning {
		color: var(--warning);
	}
	.company-meta {
		display: grid;
		grid-template-columns: 1.2fr 1fr 1fr;
		gap: 16px;
		align-items: center;
		padding: 16px 20px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
	}
	.company-meta > div {
		display: grid;
		gap: 4px;
	}
	.company-meta span,
	.company-meta small {
		color: var(--muted);
		font-size: 11px;
	}
	.company-meta b {
		font: 650 15px var(--mono);
	}
	.company-meta b small {
		font: inherit;
	}
	.button {
		min-height: 48px;
		padding: 0 18px;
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
	.company-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		padding-top: 22px;
	}
	.company-grid .company-content {
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.company-grid .company-content > section,
	.evidence-panel > section {
		padding-bottom: 26px;
	}
	.company-grid .company-content > section + section,
	.evidence-panel > section + section {
		padding-top: 25px;
		border-top: 1px solid var(--border);
	}
	.section-title {
		margin-bottom: 17px;
	}
	.section-title h2,
	.evidence-panel h2 {
		margin-top: 4px;
	}
	.muted {
		color: var(--muted);
	}
	.metric-table {
		border-top: 1px solid var(--border);
	}
	.metric-table > div {
		display: grid;
		grid-template-columns: minmax(100px, 1.15fr) repeat(3, minmax(75px, 1fr));
		align-items: center;
		gap: 8px;
		min-height: 46px;
		border-bottom: 1px solid var(--border);
		font-size: 12px;
	}
	.metric-table .metric-header {
		min-height: 34px;
		color: var(--muted);
		font-size: 10px;
	}
	.metric-table b {
		font-weight: 600;
	}
	.metric-table span,
	.metric-table strong {
		text-align: right;
		font: 500 11px var(--mono);
	}
	.chart-periods {
		display: flex;
		justify-content: flex-start;
		flex-wrap: wrap;
		gap: 4px;
		margin-bottom: 9px;
	}
	.history-ranges {
		display: inline-flex;
		width: fit-content;
		gap: 3px;
		margin-bottom: 9px;
		padding: 3px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--surface);
	}
	.history-ranges button {
		min-height: 38px;
		padding: 0 13px;
		border: 0;
		border-radius: 7px;
		background: transparent;
		color: var(--muted);
		font-size: 12px;
		font-weight: 650;
	}
	.history-ranges button[aria-pressed='true'] {
		background: var(--brand-soft);
		color: var(--selected-text);
	}
	.stored-market-data {
		margin-block: 12px;
		padding: 10px 12px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--panel-raised);
	}
	.current-analysis-link {
		display: inline-block;
		margin-block: 12px;
	}
	.stored-market-data summary {
		cursor: pointer;
		font-weight: 650;
	}
	.stored-market-data dl {
		display: flex;
		flex-wrap: wrap;
		gap: 12px 24px;
		margin: 10px 0 0;
	}
	.stored-market-data dt {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.stored-market-data dd {
		margin: 3px 0 0;
	}
	.history-coverage {
		margin: -2px 0 9px;
		color: var(--muted);
		font-size: 11px;
		line-height: 1.5;
	}
	.history-month {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding-inline: 8px;
		color: var(--muted);
		font-size: 11px;
	}
	.history-month select {
		min-height: 36px;
		border: 1px solid var(--border);
		border-radius: 9px;
		background: var(--surface);
		color: var(--text);
		padding: 0 8px;
	}
	.chart-periods button {
		min-height: 36px;
		padding: 0 12px;
		border: 1px solid transparent;
		border-radius: 9px;
		background: transparent;
		color: var(--muted);
		font-size: 11px;
	}
	.chart-periods button[aria-pressed='true'] {
		border-color: transparent;
		background: var(--brand-soft);
		color: var(--selected-text);
	}
	.caution-panel {
		margin-top: 16px;
		border: 1px solid color-mix(in srgb, var(--warning) 20%, var(--border));
		border-radius: var(--radius);
		background: var(--warn-soft);
		padding-inline: clamp(14px, 2vw, 22px);
	}
	.caution-label {
		display: flex;
		align-items: center;
		gap: 7px;
		margin-bottom: 8px;
		color: var(--warning);
		font-weight: 700;
	}
	.caution-panel p {
		margin-top: 8px;
		color: var(--muted);
	}

	.chart-visual :global(.chart:not(.indicator-pane):not(.volume-pane)) {
		height: 340px;
	}
	.chart-labels {
		display: flex;
		justify-content: space-between;
		color: var(--muted);
		font-size: 10px;
	}
	.chart-readout {
		display: grid;
		grid-template-columns: repeat(5, 1fr);
		gap: 8px;
		padding: 13px 0 0;
		margin: 0;
		list-style: none;
	}
	.chart-readout li {
		display: grid;
		gap: 3px;
		min-width: 0;
	}
	.chart-readout time {
		color: var(--muted);
		font-size: 9px;
	}
	.chart-readout b {
		font: 500 10px var(--mono);
	}
	.benchmark-comparison {
		margin-top: 20px;
		padding-top: 16px;
		border-top: 1px solid var(--border);
	}
	.benchmark-comparison h3 {
		margin: 0;
		font-size: 1rem;
	}
	.benchmark-comparison > p {
		margin: 6px 0;
		color: var(--muted);
		font-size: 0.85rem;
	}
	.benchmark-comparison dl {
		display: flex;
		flex-wrap: wrap;
		gap: 12px 28px;
		margin: 12px 0;
	}
	.benchmark-comparison dl div {
		display: grid;
		gap: 3px;
	}
	.benchmark-comparison dt {
		color: var(--muted);
		font-size: 0.8rem;
	}
	.benchmark-comparison dd {
		margin: 0;
		font: 650 1rem var(--mono);
	}
	.evidence-panel {
		min-width: 0;
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
		align-items: start;
		gap: 16px;
	}
	.price-history {
		padding: 20px !important;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
	}
	.detail-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0;
		padding: 2px;
		border: 1px solid var(--border);
		border-radius: 9px;
		background: var(--surface);
		vertical-align: middle;
		margin-block: 7px 12px;
	}
	.analysis-mode {
		display: flex;
		align-items: center;
		gap: 12px;
		margin-bottom: 14px;
		padding: 10px 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.analysis-mode .detail-toggle {
		flex: 0 0 auto;
		margin: 0;
	}
	.analysis-mode p {
		margin: 0;
		font-size: 12px;
	}
	.chart-controls {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px 14px;
		margin: 10px 0;
	}
	.chart-control-group {
		display: inline-flex;
		gap: 3px;
		padding: 3px;
		border: 1px solid var(--border);
		border-radius: 9px;
		background: var(--surface);
	}
	.chart-control-group button {
		min-height: 32px;
		padding: 4px 10px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: var(--muted);
		cursor: pointer;
		white-space: nowrap;
	}
	.chart-control-group button[aria-pressed='true'] {
		background: var(--brand-soft);
		color: var(--selected-text);
		font-weight: 700;
	}
	.chart-control-group button:disabled {
		cursor: not-allowed;
		opacity: 0.45;
	}
	.volume-toggle {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--muted);
		font-size: 12px;
	}
	.detail-toggle button {
		min-height: 34px;
		min-inline-size: 5rem;
		padding: 5px 13px;
		color: var(--muted);
		background: transparent;
		border: 0;
		border-radius: 7px;
		cursor: pointer;
		white-space: nowrap;
	}
	.detail-toggle button:focus-visible {
		outline: 2px solid var(--brand);
		outline-offset: -2px;
	}
	.detail-toggle button[aria-pressed='true'] {
		color: var(--selected-text);
		background: var(--brand-soft);
		font-weight: 700;
	}
	.mode-help {
		margin: -7px 0 12px;
		font-size: 12px;
		line-height: 1.55;
	}
	.archive-heading {
		align-self: center;
		margin-right: 4px;
		color: var(--text);
		font-size: 12px;
	}
	.archive-current {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px 10px;
		margin: 0 0 10px;
		font-size: 11px;
	}
	.archive-current button {
		min-height: 32px;
		padding: 0 10px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--surface);
		color: var(--brand);
	}
	.technical-analysis {
		margin-top: 16px;
		padding: 20px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
		scroll-margin-top: 20px;
	}
	.technical-analysis .section-title {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 10px;
		margin-bottom: 6px;
	}
	.technical-basis {
		color: var(--muted);
		font-size: 11px;
	}
	.technical-basis {
		line-height: 1.55;
		margin-bottom: 13px;
	}
	.technical-metrics {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 9px;
	}
	.technical-metric {
		display: grid;
		gap: 6px;
		min-width: 0;
		padding: 11px;
		border: 1px solid var(--border);
		border-radius: 10px;
		background: var(--panel-raised, var(--surface));
	}
	.technical-metric-heading {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 3px;
	}
	.technical-metric-heading > span {
		overflow-wrap: anywhere;
	}
	.technical-metric span {
		color: var(--muted);
		font-size: 11px;
	}
	.technical-metric strong {
		font: 650 14px/1.35 var(--mono);
		overflow-wrap: anywhere;
	}
	.financials {
		padding-top: 24px;
	}
	.evidence-panel > section:first-child {
		padding: 20px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		box-shadow: var(--research-shadow);
	}
	.checks {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	.checks > li {
		padding: 13px 0;
		border-bottom: 1px solid var(--border);
	}
	.checks > li:first-child {
		padding-top: 0;
	}
	.checks > li > div {
		display: flex;
		justify-content: space-between;
		gap: 10px;
	}
	.checks > li > p {
		margin-top: 5px;
		color: var(--muted);
		font-size: 11px;
		overflow-wrap: anywhere;
	}
	.checks > li > div > span {
		font-size: 11px;
	}
	details {
		margin-top: 8px;
	}
	details summary {
		min-height: 34px;
		cursor: pointer;
		color: var(--brand);
		font-size: 11px;
	}
	details > p,
	details dl {
		color: var(--muted);
		font-size: 11px;
	}
	details dl {
		display: grid;
		grid-template-columns: 70px 1fr;
		gap: 4px;
		margin: 8px 0 0;
	}
	details dd {
		margin: 0;
	}
	.watch-next {
		display: grid;
		gap: 14px;
		margin-block: 16px;
		padding: clamp(16px, 2.5vw, 24px);
	}
	.watch-next h2 {
		margin: 0;
	}
	.watch-next > div > p {
		margin-top: 5px;
	}
	.watch-next label {
		display: block;
		margin-block: 12px 6px;
		color: var(--muted);
		font-size: 11px;
	}
	textarea {
		width: 100%;
		min-height: 88px;
		resize: vertical;
		padding: 10px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: var(--surface);
		color: var(--text);
		font: inherit;
	}
	.watch-next form {
		margin: 0;
	}
	.memo-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
	}
	.memo-actions p {
		margin: 0;
	}
	.memo-actions button {
		margin-inline-start: auto;
	}
	.seen-button {
		min-height: 42px;
		color: var(--brand);
		border: 0;
		background: transparent;
	}
	@media (max-width: 760px) {
		.company-heading {
			align-items: center;
			gap: 10px;
		}
		.heading-actions {
			flex: 0 1 45%;
			max-width: 45%;
		}
		.heading-actions .button {
			min-height: 44px;
			padding-inline: 12px;
		}
		.company-meta {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 14px;
			padding: 15px;
		}
		.company-grid {
			grid-template-columns: 1fr;
		}
		.technical-metrics {
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}
		.evidence-panel > section:first-child {
			margin-top: 2px;
		}
	}
	@media (max-width: 430px) {
		.company-page {
			max-width: 100%;
		}
		.company-heading {
			align-items: flex-start;
		}
		.company-identity {
			gap: 11px;
		}
		h1 {
			font-size: clamp(24px, 7vw, 30px);
		}
		.identity {
			min-width: 0;
		}
		.heading-actions .button {
			min-height: 40px;
			padding-inline: 10px;
			font-size: 12px;
		}
		.eyebrow {
			font-size: 9px;
		}
		.company-meta {
			gap: 12px 10px;
			padding: 13px;
		}
		.company-meta > div {
			min-width: 0;
		}
		.company-meta span,
		.company-meta small {
			font-size: 10px;
		}
		.company-meta b {
			font-size: 13px;
		}
		.company-grid {
			gap: 18px;
			padding-top: 18px;
		}
		.technical-analysis {
			padding: 15px;
		}
		.analysis-mode {
			align-items: flex-start;
			flex-direction: column;
			gap: 8px;
		}
		.technical-metrics {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 7px;
		}
		.technical-metric {
			padding: 9px;
		}
		.price-history,
		.evidence-panel > section:first-child {
			padding: 15px !important;
		}
		.chart-visual :global(.chart:not(.indicator-pane):not(.volume-pane)) {
			height: 230px;
		}
		.metric-table > div {
			grid-template-columns: minmax(82px, 1fr) repeat(3, minmax(54px, 1fr));
			gap: 4px;
			font-size: 10px;
		}
		.metric-table span,
		.metric-table strong {
			font-size: 9px;
		}
		.chart-readout {
			grid-template-columns: repeat(3, 1fr);
		}
	}
</style>
