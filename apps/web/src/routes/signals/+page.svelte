<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import SignalTable from '$lib/components/SignalTable.svelte';
	import { messages } from '$lib/ui';
	import type { SignalListData } from '$lib/workbench';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let list = $derived(data as SignalListData & typeof data);
	let locale = $derived(page.data.locale);
	let t = $derived(messages[locale]);
	let nextHref = $derived.by(() => {
		const query = new URLSearchParams(page.url.search);
		if (list.nextCursor) query.set('cursor', list.nextCursor);
		return query.toString();
	});
	let firstHref = $derived.by(() => {
		const query = new URLSearchParams(page.url.search);
		query.delete('cursor');
		return query.toString();
	});
</script>

<svelte:head><title>{t.signals} · Trendivis</title></svelte:head>

<div class="research-page-header page-heading">
	<div>
		<h1>{t.signals}</h1>
		<p>{t.listHint}</p>
	</div>
</div>

<section class="panel filter-panel">
	<div class="panel-head">
		<h2 class="research-section-title"><Icon name="filter" size={17} />{t.filters}</h2>
	</div>
	<form method="GET" action={resolve('/signals')} class="panel-body filter-form">
		<label
			>{t.market}
			<select name="market" value={list.filters.market}>
				<option value="all">{t.all}</option><option value="US">{t.US}</option><option value="JP"
					>{t.JP}</option
				>
			</select>
		</label>
		<label
			>{t.direction}
			<select name="direction" value={list.filters.direction}>
				<option value="all">{t.allDirections}</option><option value="bullish">{t.bullish}</option
				><option value="bearish">{t.bearish}</option>
			</select>
		</label>
		<label
			>{t.minScore}<input
				type="number"
				name="minScore"
				min="0"
				max="100"
				value={list.filters.minScore}
			/></label
		>
		<label
			>{t.sort}
			<select name="sort" value={list.filters.sort}>
				<option value="score">{t.byScore}</option><option value="newest">{t.latestFirst}</option>
			</select>
		</label>
		<label>{t.from}<input type="date" name="from" value={list.filters.from} /></label>
		<label>{t.to}<input type="date" name="to" value={list.filters.to} /></label>
		<label>{t.rule}<input name="rule" value={list.filters.rule} placeholder={t.allRules} /></label>
		<label class="checkbox"
			><input
				type="checkbox"
				name="strong"
				value="on"
				checked={list.filters.strong}
			/>{t.strongOnly}</label
		>
		<div class="filter-actions research-page-actions">
			<button class="button primary">{t.apply}</button><a
				class="text-link"
				href={resolve('/signals')}>{t.reset}</a
			>
		</div>
	</form>
</section>

<section class="panel">
	<SignalTable signals={list.signals} {locale} />
	{#if list.nextCursor || page.url.searchParams.has('cursor')}
		<nav class="pagination" aria-label={t.signals}>
			{#if page.url.searchParams.has('cursor')}<a
					class="text-link"
					href={resolve(firstHref ? `/signals?${firstHref}` : '/signals')}
					><Icon name="back" size={15} />{t.first}</a
				>{/if}
			{#if list.nextCursor}<a class="text-link" href={resolve(`/signals?${nextHref}`)}
					>{t.next}<Icon name="arrow" size={15} /></a
				>{/if}
		</nav>
	{/if}
</section>

<style>
	.filter-panel {
		margin-bottom: 16px;
	}
	.filter-panel h2 {
		display: flex;
		align-items: center;
		gap: 7px;
	}
	.filter-form {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 12px;
	}
	label {
		display: grid;
		gap: 5px;
		color: var(--muted);
		font-size: 12px;
		font-weight: 650;
		min-width: 0;
	}
	select,
	input:not([type='checkbox']) {
		min-width: 0;
		width: 100%;
		min-height: 44px;
		padding: 0 10px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: var(--bg);
		color: var(--text);
		font-size: 13px;
	}
	.checkbox {
		display: flex;
		align-items: center;
		align-self: end;
		min-height: 44px;
		gap: 9px;
		cursor: pointer;
	}
	.checkbox input {
		accent-color: var(--brand);
		width: 17px;
		height: 17px;
		margin: 0;
	}
	.filter-actions,
	.pagination {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px;
	}
	.filter-actions {
		grid-column: 1 / -1;
	}
	.pagination {
		justify-content: space-between;
		padding: 0 18px;
		border-top: 1px solid var(--border);
	}
	@media (max-width: 767px) {
		.filter-form {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
