<script lang="ts">
	import { marketAnalysisInsights } from './market-analysis-insights.ts';
	import { formatMarketAnalysisEvidence } from './market-analysis-evidence.ts';

	let {
		evidence,
		focus = []
	}: {
		evidence: Record<string, unknown>;
		focus?: string[];
	} = $props();
	const headingId = $props.id();
	const values = $derived(
		Object.fromEntries(
			Object.entries(evidence).flatMap(([key, datum]) =>
				datum && typeof datum === 'object' && !Array.isArray(datum)
					? [[key, datum as Record<string, unknown>]]
					: []
			)
		)
	);
	const cards = $derived.by(() => {
		const order = new Map(focus.map((label, index) => [label, index]));
		return marketAnalysisInsights(values).toSorted(
			(a, b) => (order.get(a.indicator) ?? focus.length) - (order.get(b.indicator) ?? focus.length)
		);
	});
</script>

<section class="market-evidence" aria-labelledby={headingId}>
	<h3 id={headingId}>市場データから分かること</h3>
	{#if cards.length}
		<div class="market-evidence-grid">
			{#each cards as card (card.id)}
				<article>
					<h4>{card.indicator}</h4>
					<p class="fact">{card.fact}</p>
					<p>{card.interpretation}</p>
					<dl>
						{#each card.evidenceKeys as key (key)}
							{@const metric = formatMarketAnalysisEvidence(key, values[key] ?? {})}
							{#if metric}
								<div>
									<dt>{metric.label}</dt>
									<dd>{metric.amount}</dd>
								</div>
							{/if}
						{/each}
					</dl>
				</article>
			{/each}
		</div>
	{:else}
		<p class="empty">この分析の保存データには、比較できる銘柄の集計がありません。</p>
	{/if}
</section>

<style>
	.market-evidence {
		margin-block: 18px;
	}
	.market-evidence h3 {
		font-size: 1.08rem;
		margin: 0 0 10px;
	}
	.market-evidence-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr));
		gap: 10px;
	}
	article {
		padding: 14px;
		border: 1px solid var(--border);
		border-radius: 12px;
	}
	article h4,
	article p {
		margin: 0;
	}
	article p {
		margin-block-start: 7px;
		color: var(--muted);
		line-height: 1.6;
	}
	article .fact {
		color: var(--text);
		font-weight: 650;
	}
	dl {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 15px;
		margin: 12px 0 0;
		font-size: 0.85rem;
	}
	dt,
	.empty {
		color: var(--muted);
	}
	dd {
		margin: 3px 0 0;
		font-variant-numeric: tabular-nums;
		font-weight: 650;
	}
</style>
