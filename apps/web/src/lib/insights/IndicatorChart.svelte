<script module lang="ts">
	export type IndicatorKey =
		'sma20' | 'sma50' | 'sma200' | 'rsi14' | 'macd' | 'macdSignal' | 'macdHistogram';

	const choices: { key: IndicatorKey; label: string }[] = [
		{ key: 'sma20', label: '移動平均線 SMA 20' },
		{ key: 'sma50', label: '移動平均線 SMA 50' },
		{ key: 'sma200', label: '移動平均線 SMA 200' },
		{ key: 'rsi14', label: 'RSI 14' },
		{ key: 'macd', label: 'MACD' },
		{ key: 'macdSignal', label: 'MACD シグナル' },
		{ key: 'macdHistogram', label: 'MACD ヒストグラム' }
	];

	export function indicatorLabelForKey(key: IndicatorKey) {
		return choices.find(({ key: itemKey }) => itemKey === key)?.label ?? key;
	}

	export function indicatorModeForKey(key: IndicatorKey): 'overlay' | 'pane' {
		return key.startsWith('sma') ? 'overlay' : 'pane';
	}
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { companyLearningQuery, explainIndicator } from './learning-explanations.ts';
	import ChartPopover from './ChartPopover.svelte';

	const guideSource = $derived(
		page.route.id === '/companies/[id]'
			? companyLearningQuery(
					page.params.id,
					page.url.searchParams.get('market'),
					page.url.searchParams
				)
			: ''
	);

	let {
		points,
		currency,
		locale,
		detailed = false,
		selected = $bindable<IndicatorKey>('sma20')
	}: {
		points: readonly {
			session: string;
			close: number;
			sma20: number | null;
			sma50: number | null;
			sma200: number | null;
			rsi14: number | null;
			macd: number | null;
			macdSignal: number | null;
			macdHistogram: number | null;
		}[];
		currency: string;
		locale: 'ja' | 'en';
		detailed?: boolean;
		selected?: IndicatorKey;
	} = $props();

	const selectedLabel = $derived(indicatorLabelForKey(selected));
	const observations = $derived(
		points.flatMap((point) =>
			point[selected] == null ? [] : [{ session: point.session, value: point[selected]! }]
		)
	);
	const latest = $derived(observations.at(-1));
	const previous = $derived(observations.at(-2));
	const teaching = $derived(explainIndicator(selected, latest));
	const formatValue = (value: number) =>
		new Intl.NumberFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
			maximumFractionDigits: 3
		}).format(value);
</script>

<div class="indicator-controls">
	<label class="indicator-select">
		<span>チャートに表示する指標</span>
		<select bind:value={selected}>
			{#each choices as choice (choice.key)}<option value={choice.key}>{choice.label}</option
				>{/each}
		</select>
	</label>
	<ChartPopover id="indicator-guide" label={`${selectedLabel} の読み方`}>
		{#if latest}
			<p>
				<b>現在の値</b>
				{latest.session} 時点で {formatValue(latest.value)}{#if selected === 'rsi14'}
					/ 100{/if}
				{#if detailed && previous}（前回との差 {formatValue(latest.value - previous.value)}）{/if}
			</p>
		{:else}
			<p role="status">この期間に表示できる値がありません。</p>
		{/if}
		{#if teaching.state}<p><b>状態</b> {teaching.state}</p>{/if}
		<p>{teaching.meaning}</p>
		<p>{teaching.caveat}</p>
		<a href={resolve(`/learn${guideSource}#${teaching.lesson}`)}>くわしい解説を見る →</a>
	</ChartPopover>
	<small>
		{#if selected.startsWith('sma')}
			単位: {currency} / {locale === 'ja' ? '取引日' : 'trading day'}
		{:else if selected === 'rsi14'}
			単位: 0〜100 / {locale === 'ja' ? '取引日' : 'trading day'}
		{:else}
			差の単位: {currency} / {locale === 'ja' ? '取引日' : 'trading day'}
		{/if}
	</small>
</div>

<style>
	.indicator-controls {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.35rem 1rem;
		margin: 0.6rem 0 0.35rem;
	}
	.indicator-select {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.55rem;
		font-size: 0.9rem;
	}
	select {
		max-width: min(100%, 22rem);
		padding: 0.48rem 0.65rem;
		color: var(--text);
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.5rem;
	}
	small {
		color: var(--muted);
	}
	@media (max-width: 600px) {
		.indicator-controls,
		.indicator-select {
			align-items: flex-start;
			flex-direction: column;
		}
	}
</style>
