import { renewalChanges, renewalEnabled } from '$lib/server/insights/renewal-store.ts';
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { insightsFx, searchInsights } from '@trendivis/core';
import type { InsightsFilters, InsightsMarket } from '@trendivis/contracts';
import type { Actions, PageServerLoad } from './$types';
import {
	discoveryPresets,
	discoveryFiveDayChange,
	discoveryReason,
	filterDiscoveryCompanies,
	type DiscoveryPreset
} from '$lib/insights/discovery-presets.ts';
import type { InsightGroup, InsightsGoal, InsightsMarketChoice } from '$lib/insights/types.ts';
import {
	availableInsightGoals,
	availableInsightSorts,
	defaultUsdBudget
} from '$lib/server/insights/goal-availability.ts';
import {
	InsightsError,
	insightsContext,
	listSavedCompanyIds,
	pageSnapshot,
	parseFilters,
	saveCompany,
	snapshotFor,
	toPageResult
} from '$lib/server/insights/service.ts';

function context(event: RequestEvent) {
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

function goalsFrom(params: URLSearchParams) {
	return params
		.getAll('goals')
		.flatMap((value) => value.split(','))
		.filter(Boolean) as InsightsGoal[];
}

function filtersFor(
	params: URLSearchParams,
	market: InsightsMarket,
	allMarkets: boolean
): InsightsFilters {
	const local = new URLSearchParams(params);
	local.set('market', market);
	for (const field of ['sector', 'venue']) {
		const specificValue = params.get(`${field}${market}`);
		local.delete(field);
		if (specificValue) local.set(field, specificValue);
		else if (!allMarkets && params.get('market') === market && params.get(field)) {
			local.set(field, params.get(field)!);
		}
	}
	return parseFilters(local);
}

export const load: PageServerLoad = async (event) => {
	const params = event.url.searchParams;
	const requestedPreset = params.get('preset');
	const selected = params.get('market');
	const market: InsightsMarketChoice =
		selected === 'JP' || selected === 'US' || selected === 'ALL' ? selected : 'ALL';
	if (market !== 'US' && params.get('budgetUsd')?.trim()) {
		error(400, 'ドル予算を使う場合はUS市場を選択してください。');
	}
	const markets: InsightsMarket[] = market === 'ALL' ? ['JP', 'US'] : [market];
	const service = context(event);
	const showChanges = renewalEnabled(event.platform?.env) && params.get('view') === 'changes';
	const changesPage = Math.min(
		1000,
		Math.max(1, Number.parseInt(params.get('changesPage') ?? '1', 10) || 1)
	);
	const changes = showChanges
		? await renewalChanges(
				service,
				market,
				params.get('snapshotId'),
				params.get('rule'),
				(changesPage - 1) * 25
			)
		: null;
	const available = await Promise.allSettled(
		(showChanges ? [] : markets).map(async (key) => {
			const id = params.get(`snapshot${key}`) ?? undefined;
			const snapshot = await snapshotFor(service, key, id);
			if (id && !snapshot)
				error(409, '保存された集計版が見つかりません。条件を選び直してください。');
			return snapshot;
		})
	);
	const ready = available.flatMap((result) =>
		result.status === 'fulfilled' && result.value ? [result.value] : []
	);
	const availablePresets = Object.fromEntries(
		Object.entries(discoveryPresets).filter(([key]) => {
			if (key === 'momentum' || key === 'nearHigh52Week' || key === 'benchmark') return false;
			if (key === 'lowVolatility' && ready.some((snapshot) => snapshot.scope === 'imported'))
				return false;
			return ready.some((snapshot) =>
				snapshot.companies.some((company) => {
					switch (key) {
						case 'uptrend':
							return (
								company.average25 != null &&
								(company.sma25Change5d != null || company.priorAverage25 != null)
							);
						case 'drop':
							return discoveryFiveDayChange(company) != null;
						case 'volume':
							return company.volumeRatio20 != null;
						case 'nearHigh52Week':
							return false;
						case 'lowVolatility':
							return company.volatility20 != null;
						case 'trendChange':
							return company.trendCross5x25 === 'up' || company.trendCross5x25 === 'down';
						case 'benchmark':
							return false;
						default:
							return false;
					}
				})
			);
		})
	) as Partial<typeof discoveryPresets>;
	const preset =
		requestedPreset && Object.hasOwn(availablePresets, requestedPreset)
			? (requestedPreset as DiscoveryPreset)
			: null;
	const availableGoals = availableInsightGoals(ready, market === 'US');
	const availableSorts = availableInsightSorts(ready, {
		budgetUsd: params.get('budgetUsd') ? Number(params.get('budgetUsd')) : undefined
	});
	const canBudgetYen =
		ready.length > 0 &&
		ready.every((snapshot) => snapshot.market === 'JP' || insightsFx(snapshot) !== null);
	const effectiveParams = new URLSearchParams(params);
	if (!canBudgetYen) effectiveParams.delete('budgetYen');
	const effectiveGoals = goalsFrom(effectiveParams).filter((goal) => availableGoals.includes(goal));
	if (
		market === 'US' &&
		!canBudgetYen &&
		effectiveGoals.includes('B') &&
		!effectiveParams.get('budgetUsd')?.trim()
	) {
		effectiveParams.set('budgetUsd', String(defaultUsdBudget));
	}
	effectiveParams.delete('goals');
	for (const goal of effectiveGoals) effectiveParams.append('goals', goal);
	const requestedSort = (effectiveParams.get('sort') || 'code_asc') as NonNullable<
		InsightsFilters['sort']
	>;
	if (!availableSorts.includes(requestedSort)) {
		effectiveParams.set('sort', 'code_asc');
	}
	const pendingMarkets = markets.filter((_, index) => {
		const result = available[index];
		return result?.status === 'fulfilled' && result.value === null;
	});
	const marketErrors = markets.flatMap((key, index) => {
		const result = available[index];
		return result?.status === 'rejected'
			? [{ market: key, stale: result.reason?.status === 409 }]
			: [];
	});
	const queryFilters: InsightsFilters & {
		sectorJP?: string;
		sectorUS?: string;
		venueJP?: string;
		venueUS?: string;
	} = {
		q: params.get('q')?.trim() || undefined,
		goals: effectiveGoals,
		budgetYen: effectiveParams.get('budgetYen')
			? Number(effectiveParams.get('budgetYen'))
			: undefined,
		budgetUsd: effectiveParams.get('budgetUsd')
			? Number(effectiveParams.get('budgetUsd'))
			: undefined,
		sort: (effectiveParams.get('sort') || 'code_asc') as InsightsFilters['sort'],
		sectorJP: params.get('sectorJP') || undefined,
		sectorUS: params.get('sectorUS') || undefined,
		venueJP: params.get('venueJP') || undefined,
		venueUS: params.get('venueUS') || undefined,
		sector: selected === 'JP' || selected === 'US' ? params.get('sector') || undefined : undefined,
		venue: selected === 'JP' || selected === 'US' ? params.get('venue') || undefined : undefined
	};
	const marketResults = ready.map((snapshot) => {
		const key = snapshot.market;
		try {
			const filters = filtersFor(effectiveParams, key, market === 'ALL');
			const result = searchInsights(snapshot, filters);
			const presetMatches = preset ? filterDiscoveryCompanies(snapshot.companies, preset) : null;
			const presetIds = presetMatches
				? new Set(presetMatches.map(({ company }) => company.id))
				: null;
			const items =
				filters.sort === 'cost_asc' && key === 'US' && insightsFx(snapshot) === null
					? [...result.items].sort((left, right) => {
							const leftCost = left.nativeCost;
							const rightCost = right.nativeCost;
							if (leftCost === null) return rightCost === null ? 0 : 1;
							if (rightCost === null) return -1;
							return (
								leftCost - rightCost || left.company.code.localeCompare(right.company.code, 'en')
							);
						})
					: result.items;
			const displayItems = presetIds
				? items.filter(({ company }) => presetIds.has(company.id))
				: items;
			const missing52Week =
				preset === 'nearHigh52Week'
					? items.filter(({ company }) => company.high52Week == null || company.close == null)
							.length
					: 0;
			if (preset && presetMatches) {
				const order = new Map(presetMatches.map(({ company }, index) => [company.id, index]));
				displayItems.sort(
					(a, b) => (order.get(a.company.id) ?? 0) - (order.get(b.company.id) ?? 0)
				);
			}
			return {
				group: {
					market: key,
					snapshot: pageSnapshot(snapshot),
					counts: preset
						? {
								total: result.counts.total,
								matched: displayItems.length,
								excluded:
									result.counts.total - displayItems.length - result.counts.unknown - missing52Week,
								unknown: result.counts.unknown + missing52Week
							}
						: result.counts,
					unknownByGoal: result.unknownByGoal,
					relaxations: result.relaxations,
					missing52Week
				} satisfies Omit<InsightGroup, 'items'> & { missing52Week: number },
				matches: displayItems
			};
		} catch (cause) {
			if (cause instanceof InsightsError) error(cause.status, cause.message);
			throw cause;
		}
	});

	const pageSize = 25;
	const totalMatches = marketResults.reduce((sum, { matches }) => sum + matches.length, 0);
	const totalPages = Math.max(1, Math.ceil(totalMatches / pageSize));
	const requestedPage = Number(params.get('page') ?? '1');
	const page =
		Number.isSafeInteger(requestedPage) && requestedPage > 0
			? Math.min(requestedPage, totalPages)
			: 1;
	const start = (page - 1) * pageSize;
	const end = Math.min(start + pageSize, totalMatches);
	const maxMarketMatches = Math.max(0, ...marketResults.map(({ matches }) => matches.length));
	const rows: {
		market: InsightsMarket;
		snapshot: Pick<InsightGroup['snapshot'], 'id'>;
		match: ReturnType<typeof searchInsights>['items'][number];
	}[] = [];
	// Keep each market's ranking and show both markets on the first page when both have matches.
	for (let index = 0; index < maxMarketMatches; index++) {
		for (const {
			group: { market, snapshot },
			matches
		} of marketResults) {
			const match = matches[index];
			if (match) rows.push({ market, snapshot, match });
		}
	}
	const visible = rows.slice(start, end);
	const groups = marketResults.map(({ group }) => ({
		...group,
		discoveryReasons: preset
			? Object.fromEntries(
					visible.flatMap(({ market, match }) => {
						if (market !== group.market) return [];
						const reason = discoveryReason(match.company, preset);
						return reason ? [[match.company.id, reason]] : [];
					})
				)
			: {}
	}));
	const savedIds = await listSavedCompanyIds(service);
	const sectors = ready.map((snapshot) => ({
		market: snapshot.market,
		options: Array.from(
			new Map(
				snapshot.companies.flatMap((company) =>
					company.sector && company.sectorName
						? [[company.sector, company.sectorName] as const]
						: []
				)
			).entries()
		).map(([code, name]) => ({ code, name }))
	}));
	const venues = ready.map((snapshot) => ({
		market: snapshot.market,
		options: [...new Set(snapshot.companies.map(({ venue }) => venue))].sort()
	}));
	return {
		mode: service.mode,
		canSearchIndices: service.mode === 'private' && !showChanges,
		changes,
		changesPage,
		market,
		filters: queryFilters,
		snapshots: Object.fromEntries(
			ready.map((snapshot) => [snapshot.market, pageSnapshot(snapshot)])
		),
		pendingMarkets,
		marketErrors,
		availableGoals,
		availableSorts,
		canBudgetYen,
		groups,
		items: visible.map(({ market, snapshot, match }) => toPageResult(market, snapshot, match)),
		pagination: { page, totalPages, totalMatches, first: totalMatches ? start + 1 : 0, last: end },
		savedIds,
		sectors,
		venues,
		preset,
		presets: availablePresets
	};
};

export const actions = {
	save: async (event) => {
		const form = await event.request.formData();
		try {
			const goals = form
				.getAll('goals')
				.flatMap((value) => String(value).split(','))
				.filter(Boolean);
			const saved = await saveCompany(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				snapshotId: String(form.get('snapshotId') ?? ''),
				goals,
				budgetYen: form.has('budgetYen') ? String(form.get('budgetYen')) : undefined,
				budgetUsd: form.has('budgetUsd') ? String(form.get('budgetUsd')) : undefined
			});
			return saved;
		} catch (error) {
			const market = String(form.get('market') ?? '');
			const instrumentId = String(form.get('instrumentId') ?? '');
			if (error instanceof InsightsError)
				return fail(error.status, { saved: false, market, instrumentId, message: error.message });
			return fail(503, { saved: false, market, instrumentId, message: '保存できませんでした。' });
		}
	}
} satisfies Actions;
