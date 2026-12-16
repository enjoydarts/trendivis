<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { number } from '$lib/ui';
	import { instrumentName } from '@trendivis/providers/names';
	import { universeMessages } from './messages';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let t = $derived(universeMessages[data.locale]);
	let date = $derived(
		new Intl.DateTimeFormat(data.locale, {
			timeZone: 'Asia/Tokyo',
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23'
		})
	);

	function pageLink(after?: string) {
		const query = new URLSearchParams({ session: data.session, asOf: data.asOf });
		if (after) query.set('after', after);
		return `/market-data/watchlist/analysis/universe?${query}` as const;
	}

	let replayQuery = $derived(new URLSearchParams({ session: data.session, asOf: data.asOf }));
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data/watchlist/analysis')}>
	<Icon name="back" size={15} />
	{t.back}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
	<a
		class="button"
		href={resolve(`/market-data/watchlist/analysis/historical-input?${replayQuery}`)}>{t.replay}</a
	>
</div>

<div class="panel-stack">
	<section class="panel" aria-labelledby="roster-query">
		<div class="panel-head">
			<h2 id="roster-query" class="research-section-title">{t.query}</h2>
		</div>
		<form
			class="panel-body filters"
			method="get"
			action={resolve('/market-data/watchlist/analysis/universe')}
		>
			<label>{t.session}<input type="date" name="session" value={data.session} required /></label>
			<label
				>{t.asOf}<input
					type="datetime-local"
					name="asOf"
					value={data.asOf}
					step="1"
					required
				/></label
			>
			<button class="button primary">{t.show}</button>
		</form>
	</section>

	<section class="panel" aria-labelledby="roster-result">
		<div class="panel-head">
			<h2 id="roster-result" class="research-section-title">{t.result}</h2>
		</div>
		{#if data.result?.snapshot}
			{@const snapshot = data.result.snapshot}
			<dl class="panel-body metrics">
				<div>
					<dt>{t.completion}</dt>
					<dd>
						<time datetime={snapshot.completedAt}
							>{date.format(new Date(snapshot.completedAt))}</time
						>
					</dd>
				</div>
				<div>
					<dt>{t.pages}</dt>
					<dd class="numeric">{number(snapshot.masterPageCount, data.locale)}</dd>
				</div>
				<div>
					<dt>{t.members}</dt>
					<dd class="numeric">{number(snapshot.members, data.locale)}</dd>
				</div>
				<div>
					<dt>{t.supported}</dt>
					<dd class="numeric">{number(snapshot.supported, data.locale)}</dd>
				</div>
				<div>
					<dt>{t.withPrice}</dt>
					<dd class="numeric">{number(snapshot.withPrice, data.locale)}</dd>
				</div>
			</dl>
			<div class="table-wrap">
				<table class="table" aria-labelledby="roster-result">
					<thead
						><tr
							><th scope="col">{t.code}</th><th scope="col">{t.instrument}</th><th scope="col"
								>{t.price}</th
							></tr
						></thead
					>
					<tbody>
						{#each data.result.items as item (item.code)}
							<tr
								><th scope="row" class="numeric">{item.code}</th>
								<td
									>{item.instrument
										? instrumentName(item.instrument, data.locale)
										: t.unsupported}</td
								>
								<td>{item.hasPrice ? t.priceSaved : t.priceMissing}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if data.result.next || data.result.items.length < snapshot.members}
				<nav class="panel-body paging" aria-label={t.paging}>
					<a class="text-link" href={resolve(pageLink())}>{t.start}</a>
					{#if data.result.next}<a class="button" href={resolve(pageLink(data.result.next))}
							>{t.next}</a
						>{/if}
				</nav>
			{/if}
			<p class="panel-body muted small">{t.coverage}</p>
		{:else}
			<p class="panel-body muted">{data.result ? t.unavailable : t.empty}</p>
		{/if}
	</section>
</div>

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.filters {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr) auto;
		align-items: end;
		gap: 12px;
	}
	.filters label {
		display: grid;
		gap: 5px;
		min-width: 0;
		font-size: 13px;
		color: var(--muted);
	}
	.filters input {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding-inline: 10px;
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 7px;
		color: var(--text);
		font: inherit;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
		gap: 12px;
		margin: 0;
	}
	.metrics dt {
		color: var(--muted);
		font-size: 12px;
	}
	.metrics dd {
		margin: 2px 0 0;
	}
	.paging {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 12px;
	}
	@media (max-width: 590px) {
		.filters {
			grid-template-columns: 1fr;
		}
		.filters input {
			max-width: 420px;
		}
	}
</style>
