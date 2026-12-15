<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import type { InsightsFilters, InsightsMarket } from '@trendivis/contracts';
	import {
		formatCurrency,
		marketVenueLabel,
		formatPercent,
		goalNames,
		type InsightCompanyResult
	} from './types.ts';
	import CompanyLogo from './CompanyLogo.svelte';

	type Props = {
		items: InsightCompanyResult[];
		savedIds?: string[];
		saveResult?: { market?: string; instrumentId?: string; saved?: boolean; message?: string };
		locale?: 'ja' | 'en';
		showSave?: boolean;
		budgetYen?: number;
		budgetUsd?: number;
		filters?: InsightsFilters;
		returnTo?: string;
		discoveryReasons?: Record<string, string>;
		showMarket?: boolean;
	};
	let {
		items,
		savedIds = [],
		saveResult,
		locale = 'ja',
		showSave = true,
		budgetYen,
		budgetUsd,
		filters,
		returnTo,
		discoveryReasons,
		showMarket = false
	}: Props = $props();
	const currency = (market: InsightsMarket) => (market === 'JP' ? 'JPY' : 'USD');
	const discoveryReason = (item: InsightCompanyResult) =>
		discoveryReasons?.[`${item.market}:${item.company.id}`];

	function companyUrl(item: InsightCompanyResult) {
		const params = new URLSearchParams({ market: item.market, snapshotId: item.snapshotId });
		const saved = item as InsightCompanyResult & {
			goals?: InsightsFilters['goals'];
			budgetYen?: number;
			budgetUsd?: number;
		};
		const selected = filters ?? {
			goals: saved.goals ?? [],
			budgetYen: saved.budgetYen,
			budgetUsd: saved.budgetUsd
		};
		if (selected.goals.length) params.set('goals', selected.goals.join(','));
		if (selected.budgetYen !== undefined) params.set('budgetYen', String(selected.budgetYen));
		if (selected.budgetUsd !== undefined && item.market === 'US')
			params.set('budgetUsd', String(selected.budgetUsd));
		if (selected.q) params.set('q', selected.q);
		if (selected.sort) params.set('sort', selected.sort);
		if (selected.sector) params.set('sector', selected.sector);
		if (selected.venue) params.set('venue', selected.venue);
		if (returnTo) params.set('returnTo', `${returnTo}#company-${item.company.id}`);
		return `${resolve('/companies/[id]', { id: item.company.id })}?${params.toString()}`;
	}
</script>

<div class="company-list">
	{#each items as item (`${item.company.id}:${item.snapshotId}`)}
		{@const company = item.company}
		{@const market = item.market}
		<article class="company-row" id={`company-${company.id}`}>
			<div class="company-main">
				<CompanyLogo
					market={item.market}
					ticker={company.code}
					name={company.name}
					domain={company.officialDomain}
					size={42}
				/>
				<div class="company-row-info">
					<div class="identity">
						<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
						<a class="company-name" href={companyUrl(item)}>{company.name}</a>
						<span class="code">{company.code}</span>
						{#if showMarket}<span class="market-label">{market === 'JP' ? '日本株' : '米国株'}</span
							>{/if}
						<span class="sector">{company.sectorName ?? '業種未登録'}</span>
					</div>
					<p class="reason">
						{#if item.checks.length}
							{#each item.checks as check, index (check.goal)}
								{#if index > 0}<span aria-hidden="true"> · </span>{/if}
								<span class:unknown={check.state === 'unknown'}
									>{goalNames[check.goal]}
									{#if check.goal === 'B'}{formatCurrency(
											item.nativeCost,
											currency(market),
											market === 'JP' ? 'ja-JP' : 'en-US'
										)}{:else if check.goal === 'D' && item.trailingYield !== null}{formatPercent(
											item.trailingYield,
											locale === 'ja' ? 'ja-JP' : 'en-US'
										)}{:else if check.goal === 'D'}確認中{:else if check.goal === 'V' && check.value !== null}{check.value.toFixed(
											1
										)}倍{:else if check.goal === 'T' && check.value !== null}{formatCurrency(
											check.value,
											currency(market),
											market === 'JP' ? 'ja-JP' : 'en-US'
										)}{:else if check.value !== null && check.value !== undefined}{formatPercent(
											check.value,
											locale === 'ja' ? 'ja-JP' : 'en-US'
										)}{:else}確認中{/if}</span
								>
							{/each}
						{:else}
							{marketVenueLabel(market, company.venue)} · {company.sectorName ?? '業種未登録'}
						{/if}
					</p>
					{#if discoveryReason(item)}<p class="discovery-reason">{discoveryReason(item)}</p>{/if}
				</div>
			</div>
			<div class="numbers" class:single={item.trailingYield === null}>
				<div>
					<small>{market === 'JP' ? '100株の目安' : '1株の目安'}</small>
					<strong
						>{formatCurrency(
							item.costYen ?? item.nativeCost,
							item.costYen === null && market === 'US' ? 'USD' : 'JPY'
						)}</strong
					>
					{#if company.close !== null}
						<small>{formatCurrency(company.close, currency(market))} × {item.shares}株</small>
					{/if}
				</div>
				{#if item.trailingYield !== null}
					<div>
						<small>実績配当利回り</small>
						<strong class:positive={item.trailingYield > 0}
							>{formatPercent(item.trailingYield)}</strong
						>
						{#if company.dividendPerShare !== null}
							<small>1株あたり {formatCurrency(company.dividendPerShare, currency(market))}</small>
						{/if}
					</div>
				{/if}
			</div>
			<div class="actions">
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
				<a class="details" href={companyUrl(item)}>会社を見る <span aria-hidden="true">↗</span></a>
				{#if showSave}
					{#if !savedIds.includes(`${market}:${company.id}`)}<form
							method="POST"
							action="?/save"
							use:enhance
						>
							<input type="hidden" name="market" value={market} />
							<input type="hidden" name="instrumentId" value={company.id} />
							<input type="hidden" name="snapshotId" value={item.snapshotId} />
							{#if budgetYen !== undefined}<input
									type="hidden"
									name="budgetYen"
									value={budgetYen}
								/>{/if}
							{#if budgetUsd !== undefined && market === 'US'}<input
									type="hidden"
									name="budgetUsd"
									value={budgetUsd}
								/>{/if}
							{#each item.checks as check (check.goal)}<input
									type="hidden"
									name="goals"
									value={check.goal}
								/>{/each}
							<button aria-label={`${company.name}を気になるに保存`} title="気になるに保存"
								>＋ 気になる</button
							>
						</form>{:else}<span class="saved-label">保存済み</span>{/if}
				{/if}
				{#if saveResult?.market === market && saveResult.instrumentId === company.id}
					{#if saveResult.saved}<p class="save-feedback positive" role="status">
							気になる会社に保存しました。
						</p>{:else if saveResult.message}<p class="save-feedback warning" role="alert">
							{saveResult.message}
						</p>{/if}
				{/if}
			</div>
		</article>
	{/each}
</div>

<style>
	.company-list {
		border-top: 1px solid var(--border);
	}
	.company-row {
		display: grid;
		grid-template-columns: minmax(205px, 1.1fr) minmax(245px, 1fr) auto;
		align-items: center;
		gap: clamp(14px, 2vw, 26px);
		padding: 18px 5px;
		border-bottom: 1px solid var(--border);
	}
	.company-row:last-child {
		border-bottom: 0;
	}
	.company-main {
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.company-row-info {
		min-width: 0;
	}
	.identity {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 5px 9px;
	}
	.company-name {
		font-size: 16px;
		font-weight: 680;
		letter-spacing: -0.02em;
	}
	.company-name:hover,
	.details:hover {
		color: var(--brand);
	}
	.code {
		font: 12px var(--mono);
		color: var(--muted);
	}
	.market-label {
		font-size: 11px;
		color: var(--muted);
		background: var(--surface-muted, #f1f4f8);
		padding: 2px 6px;
		border-radius: 999px;
	}
	.discovery-reason {
		margin-top: 4px;
		font-size: 12px;
		color: var(--ink, #344155);
		line-height: 1.5;
	}
	.sector {
		font-size: 12px;
		color: var(--muted);
	}
	.reason {
		margin-top: 7px;
		color: var(--muted);
		font-size: 11px;
		line-height: 1.55;
	}
	.unknown {
		color: var(--warning);
	}
	.numbers {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
	}
	.numbers.single {
		grid-template-columns: minmax(0, 1fr);
	}
	.numbers div {
		display: grid;
		gap: 4px;
		min-width: 0;
	}
	.numbers small {
		color: var(--muted);
		font-size: 11px;
	}
	.numbers strong {
		font: 650 12px var(--mono);
		white-space: nowrap;
	}
	.positive {
		color: var(--positive);
	}
	.actions {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 12px;
		flex-wrap: wrap;
	}
	.save-feedback {
		flex-basis: 100%;
		max-width: 100%;
		margin: -4px 0 0;
		font-size: 12px;
		line-height: 1.4;
		text-align: right;
		overflow-wrap: anywhere;
	}
	.warning {
		color: var(--negative);
	}
	.details {
		font-size: 12px;
		font-weight: 650;
		white-space: nowrap;
	}
	button {
		min-height: 38px;
		padding: 0 12px;
		border: 1px solid var(--border);
		border-radius: 9px;
		color: var(--selected-text);
		background: transparent;
		font-size: 11px;
		font-weight: 650;
		white-space: nowrap;
	}
	button:hover {
		border-color: transparent;
		color: var(--selected-text);
		background: var(--brand-soft);
	}
	.saved-label {
		color: var(--selected-text);
		font-size: 11px;
		font-weight: 650;
		white-space: nowrap;
	}
	@media (max-width: 900px) {
		.company-row {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 12px 14px;
		}
		.numbers {
			grid-column: 1 / -1;
			grid-row: 2;
			padding: 12px 0 2px;
			border-top: 1px solid var(--border);
		}
		.actions {
			grid-column: 1 / -1;
			justify-content: space-between;
		}
	}
	@media (max-width: 520px) {
		.company-row {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 11px;
		}
		.numbers {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 8px;
		}
		.numbers.single {
			grid-template-columns: minmax(0, 1fr);
		}
		.numbers small {
			font-size: 9px;
			line-height: 1.3;
		}
		.numbers strong {
			font-size: 10px;
			white-space: normal;
		}
		.actions {
			gap: 14px;
		}
	}
</style>
