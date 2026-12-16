<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import Icon from '$lib/components/Icon.svelte';
	import { learningGuideLessons as lessons } from '$lib/insights/learning-guide-content.ts';

	const topics = [
		{ title: '価格と取引量', ids: ['candles', 'volume', '52week'] },
		{ title: 'トレンドと勢い', ids: ['sma', 'rsi14', 'macd', 'adx14'] },
		{ title: '値動きの幅と比較', ids: ['bollinger', 'atr14', 'volatility', 'relative-strength'] }
	];
	const topicsWithLessons = topics.map((topic) => ({
		...topic,
		lessons: topic.ids.flatMap((id) => lessons.filter((lesson) => lesson.id === id))
	}));
	const aliases: Record<string, string[]> = {
		sma: ['sma50', 'sma200', 'ema', 'ema12', 'ema26'],
		macd: ['macdSignal', 'macdHistogram'],
		bollinger: ['bbLower'],
		'52week': ['low52w', 'high52wDeviationPct', 'low52wDeviationPct']
	};
	const source = $derived(page.url.searchParams.get('from'));
	const market = $derived(page.url.searchParams.get('market'));
	const companyId = $derived(
		source && /^[a-z0-9_:.~-]+$/i.test(source) && source !== '.' && source !== '..' ? source : null
	);
	const chartSection = $derived.by(() => {
		const params = new URLSearchParams();
		if (market === 'JP' || market === 'US') params.set('market', market);
		for (const key of ['event', 'observation', 'snapshotId', 'returnTo', 'period']) {
			const value = page.url.searchParams.get(key);
			if (value) params.set(key, value);
		}
		return (params.size ? `?${params}` : '') + '#price-analysis';
	});
</script>

<svelte:head>
	<title>学習ガイド · Trendivis</title>
	<meta
		name="description"
		content="実際の株価チャートを見ながら、ローソク足やテクニカル指標の読み方を学べます。"
	/>
</svelte:head>

<div class="learn-page">
	<header class="page-heading research-page-header">
		<div>
			<h1>学習ガイド</h1>
			<p>ローソク足や指標の読み方を、例題と実際の株価チャートで学べます。</p>
		</div>
		<div class="research-page-actions">
			{#if companyId}
				<a class="button" href={resolve(`/companies/${companyId}${chartSection}`)}
					>見ていた銘柄に戻る</a
				>
			{:else}
				<a class="button" href={resolve('/discover')}>練習する銘柄を探す</a>
			{/if}
		</div>
	</header>

	<div class="learn-layout">
		<nav class="panel contents" aria-labelledby="contents-title">
			<h2 id="contents-title" class="research-section-title">目次</h2>
			{#each topicsWithLessons as topic (topic.title)}
				<div class="topic">
					<h3>{topic.title}</h3>
					<ul>
						{#each topic.lessons as lesson (lesson.id)}
							<li><a href={`#${lesson.id}`}>{lesson.title}</a></li>
						{/each}
					</ul>
				</div>
			{/each}
		</nav>

		<div class="lessons">
			{#each topicsWithLessons as topic (topic.title)}
				<section class="lesson-group" aria-labelledby={`group-${topic.lessons[0]?.id}`}>
					<h2 class="research-section-title" id={`group-${topic.lessons[0]?.id}`}>{topic.title}</h2>
					{#each topic.lessons as lesson (lesson.id)}
						<article class="panel lesson" id={lesson.id} aria-labelledby={`title-${lesson.id}`}>
							{#each [...new Set([lesson.link, ...(aliases[lesson.id] ?? [])])] as alias (alias)}
								{#if alias !== lesson.id}<span id={alias} class="anchor" aria-hidden="true"
									></span>{/if}
							{/each}
							<h3 id={`title-${lesson.id}`}>{lesson.title}</h3>
							<p class="intro">{lesson.intro}</p>
							<div class="reading">
								<div>
									<h4>チャートの読み方</h4>
									<p>{lesson.read}</p>
								</div>
								<div class="example">
									<h4>例題</h4>
									<p>{lesson.example}</p>
								</div>
							</div>
							<h4>読み違えやすい点</h4>
							<p>{lesson.pitfall}</p>
							<details>
								<summary>計算方法</summary>
								<p>{lesson.calculation}</p>
							</details>
							<div class="practice">
								<h4>チャートで試す</h4>
								<p>{lesson.practice}</p>
								<a
									href={resolve(companyId ? `/companies/${companyId}${chartSection}` : '/discover')}
								>
									{companyId ? '銘柄詳細に戻る' : '練習する銘柄を選ぶ'}
									<Icon name="arrow" size={15} />
								</a>
							</div>
						</article>
					{/each}
				</section>
			{/each}
		</div>
	</div>
</div>

<style>
	.learn-page {
		max-width: 1200px;
		margin-inline: auto;
	}
	h1,
	h2,
	h3,
	h4,
	p {
		margin: 0;
	}
	.page-heading {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 14px 20px;
		margin-block-end: 22px;
	}
	.page-heading p {
		margin-top: 6px;
	}
	p {
		color: var(--muted);
		line-height: 1.7;
	}
	.learn-layout {
		display: grid;
		grid-template-columns: minmax(200px, 245px) minmax(0, 1fr);
		align-items: start;
		gap: 20px;
	}
	.panel {
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--surface);
	}
	.contents {
		position: sticky;
		top: 72px;
		max-height: calc(100dvh - 88px);
		overflow-y: auto;
		padding: 16px;
	}
	.contents h2 {
		font-size: 1.1rem;
	}
	.topic {
		margin-top: 14px;
	}
	.topic h3 {
		font-size: 0.8rem;
		color: var(--muted);
	}
	.topic ul {
		padding: 0;
		margin: 4px 0 0;
		list-style: none;
	}
	.topic a {
		display: block;
		padding: 6px;
		border-radius: 6px;
		color: var(--text);
		text-decoration: none;
		font-size: 0.9rem;
	}
	.topic a:hover,
	.topic a:focus-visible {
		background: var(--panel-raised);
		text-decoration: underline;
	}
	.lesson-group {
		display: grid;
		gap: 14px;
	}
	.lesson-group + .lesson-group {
		margin-top: 28px;
	}
	.lesson {
		padding: clamp(16px, 3vw, 24px);
		overflow-wrap: anywhere;
	}
	.lesson,
	.anchor {
		scroll-margin-top: 76px;
	}
	.anchor {
		display: block;
	}
	.lesson:target,
	.lesson:has(.anchor:target) {
		border-color: var(--brand);
	}
	.lesson h3 {
		font-size: 1.22rem;
	}
	.lesson h4 {
		margin-bottom: 4px;
		font-size: 0.95rem;
	}
	.intro {
		margin-top: 6px;
	}
	.reading {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		align-items: start;
		gap: 16px;
		margin: 16px 0;
	}
	.example {
		padding: 12px 14px;
		background: var(--panel-raised);
		border: 1px solid var(--border);
		border-radius: 8px;
	}
	details {
		margin-top: 12px;
	}
	summary {
		cursor: pointer;
		font-weight: 650;
	}
	details p {
		margin-top: 6px;
	}
	.practice {
		margin-top: 16px;
		padding-top: 14px;
		border-top: 1px solid var(--border);
	}
	.practice a {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		margin-top: 6px;
	}
	@media (max-width: 800px) {
		.learn-layout {
			grid-template-columns: minmax(0, 1fr);
		}
		.contents {
			position: static;
			max-height: none;
		}
	}
	@media (max-width: 520px) {
		.reading {
			grid-template-columns: minmax(0, 1fr);
		}
		.lesson,
		.anchor {
			scroll-margin-top: 64px;
		}
	}
</style>
