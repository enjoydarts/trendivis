import {
	insightsRuleVersion,
	type InsightsCheck,
	type InsightsCompany,
	type InsightsFilters,
	type InsightsGoal,
	type InsightsSnapshot
} from '@trendivis/contracts';
import { insightsSectorName } from './insights-sectors.ts';

export function insightsFx(snapshot: InsightsSnapshot) {
	if (snapshot.market !== 'US' || !snapshot.fx) return null;
	const days = (Date.parse(snapshot.session) - Date.parse(snapshot.fx.date)) / 86_400_000;
	return days >= 0 && days <= 3 && snapshot.fx.rate > 0 && Number.isFinite(snapshot.fx.rate)
		? snapshot.fx
		: null;
}

function growth(current: number | null, previous: number | null) {
	return current !== null &&
		Number.isFinite(current) &&
		previous !== null &&
		Number.isFinite(previous) &&
		previous > 0
		? (current - previous) / previous
		: null;
}

function priceChange(company: InsightsCompany) {
	return company.close !== null && company.close > 0
		? growth(company.close, company.previousAdjustedClose)
		: null;
}

function decimalParts(value: number) {
	const [mantissa, exponent = '0'] = value.toString().split('e');
	const [integer, fraction = ''] = mantissa.split('.');
	return { units: BigInt(integer + fraction), scale: fraction.length - Number(exponent) };
}

function multiplyPrice(left: ReturnType<typeof decimalParts>, rate: number) {
	const right = decimalParts(rate);
	return { units: left.units * right.units, scale: left.scale + right.scale };
}

function priceNumber(value: ReturnType<typeof decimalParts> | null) {
	return value ? Number(`${value.units}e${-value.scale}`) : null;
}

function withinBudget(amount: ReturnType<typeof decimalParts> | null, budget: number) {
	if (!amount || !Number.isFinite(budget)) return null;
	const limit = decimalParts(budget);
	const gap = amount.scale - limit.scale;
	return gap >= 0
		? amount.units <= limit.units * 10n ** BigInt(gap)
		: amount.units * 10n ** BigInt(-gap) <= limit.units;
}

export function insightsFinancialPeriodExpired(session: string, period: string | undefined) {
	if (!period) return false;
	const date = new Date(session + 'T00:00:00Z');
	const day = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() - 15);
	const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	date.setUTCDate(Math.min(day, lastDay));
	return period < date.toISOString().slice(0, 10) || period > session;
}

export function insightsPriceWindow(chart: readonly InsightsCompany['chart'][number][]) {
	const prices = chart.slice(-30).map((point) => point.close);
	const available =
		prices.length === 30 &&
		prices.every((price) => price !== null && Number.isFinite(price) && price > 0);
	const average = (values: readonly number[]) =>
		values.reduce((sum, value) => sum + value, 0) / values.length;
	return {
		previousAdjustedClose: prices.at(-2) ?? null,
		average25: available ? average(prices.slice(5) as number[]) : null,
		priorAverage25: available ? average(prices.slice(0, 25) as number[]) : null
	};
}

type InsightsSplit = { session: string; priceFactor: number };

function insightsSplitMultiplier(splits: readonly InsightsSplit[], date: string, session: string) {
	let multiplier = 1;
	const dates = new Set<string>();
	for (const split of splits) {
		if (split.session <= date || split.session > session) continue;
		if (dates.has(split.session) || !Number.isFinite(split.priceFactor) || split.priceFactor <= 0)
			return null;
		dates.add(split.session);
		multiplier *= split.priceFactor;
	}
	return Number.isFinite(multiplier) && multiplier > 0 ? multiplier : null;
}

/** Read raw closes on the split basis of the final session, preserving calendar gaps. */
export function adjustInsightsCloses(
	chart: readonly InsightsCompany['chart'][number][],
	splits: readonly InsightsSplit[],
	session: string
) {
	return chart
		.filter((point) => point.date <= session)
		.map(({ date, close }) => {
			const factor = insightsSplitMultiplier(splits, date, session);
			return { date, close: close !== null && factor !== null ? close * factor : null };
		});
}

/** Sum USD cash events on the closing share basis. Coverage must include the entire window. */
export function insightsUsdDividends(input: {
	session: string;
	coveredFrom: string;
	coveredThrough: string;
	events: readonly { id: string; exDate: string; currency: string; amount: number }[];
	splits: readonly InsightsSplit[];
}) {
	const start = new Date(input.session + 'T00:00:00Z');
	const month = start.getUTCMonth();
	start.setUTCFullYear(start.getUTCFullYear() - 1);
	if (month !== start.getUTCMonth()) start.setUTCDate(0);
	start.setUTCDate(start.getUTCDate() + 1);
	const from = start.toISOString().slice(0, 10);
	if (input.coveredFrom > from || input.coveredThrough < input.session) return null;
	const ids = new Set<string>();
	let amount = 0;
	for (const event of input.events) {
		if (event.exDate < from || event.exDate > input.session) continue;
		const factor = insightsSplitMultiplier(input.splits, event.exDate, input.session);
		if (
			!event.id ||
			ids.has(event.id) ||
			event.currency !== 'USD' ||
			!Number.isFinite(event.amount) ||
			event.amount < 0 ||
			factor === null
		)
			return null;
		ids.add(event.id);
		amount += event.amount * factor;
	}
	return Number.isFinite(amount) ? amount : null;
}

export function insightsPeerMetrics(
	companies: readonly InsightsCompany[],
	metric: 'equityRatio' | 'per'
) {
	const peers = new Map<string, Map<string, InsightsCompany>>();
	for (const company of [...companies].sort(
		(a, b) => a.code.localeCompare(b.code, 'en') || a.id.localeCompare(b.id, 'en')
	)) {
		const value = company[metric];
		if (
			!company.sector ||
			!company.issuerId ||
			value === null ||
			!Number.isFinite(value) ||
			(metric === 'per' && value <= 0)
		)
			continue;
		const issuers = peers.get(company.sector) ?? new Map<string, InsightsCompany>();
		if (!issuers.has(company.issuerId)) issuers.set(company.issuerId, company);
		peers.set(company.sector, issuers);
	}
	const sectors = new Map(
		[...peers].map(([sector, issuers]) => {
			const ranked = [...issuers.values()].sort((a, b) => a[metric]! - b[metric]!);
			const positions = new Map(ranked.map((company, position) => [company.issuerId, position]));
			return [sector, { ranked, positions }] as const;
		})
	);
	return new Map(
		companies.map((company) => {
			const sector = company.sector && sectors.get(company.sector);
			if (!sector || !company.issuerId) return [company.id, null] as const;
			const own = sector.positions.get(company.issuerId);
			const count = sector.ranked.length - (own === undefined ? 0 : 1);
			if (count === 0) return [company.id, null] as const;
			const at = (position: number) =>
				sector.ranked[own !== undefined && position >= own ? position + 1 : position][metric]!;
			const median = (at(Math.floor((count - 1) / 2)) + at(Math.floor(count / 2))) / 2;
			return [company.id, { count, median }] as const;
		})
	);
}

export function evaluateInsights(
	snapshot: InsightsSnapshot,
	company: InsightsCompany,
	filters: InsightsFilters
) {
	const { close, dividendPerShare } = company;
	const market = snapshot.market;
	const shares = market === 'JP' ? 100 : 1;
	const currency = market === 'JP' ? 'JPY' : 'USD';
	const native =
		close !== null && Number.isFinite(close) && close > 0
			? multiplyPrice(decimalParts(close), shares)
			: null;
	const fx = insightsFx(snapshot);
	const yen = market === 'JP' ? native : native && fx ? multiplyPrice(native, fx.rate) : null;
	const nativeCost = priceNumber(native);
	const costYen = priceNumber(yen);
	const financialExpired = insightsFinancialPeriodExpired(
		snapshot.session,
		company.financialPeriod
	);
	const trailingYield =
		nativeCost !== null &&
		close !== null &&
		dividendPerShare !== null &&
		(market === 'US' || !financialExpired)
			? dividendPerShare / close
			: null;
	const change = priceChange(company);
	const revenueGrowth = financialExpired ? null : growth(company.revenue, company.previousRevenue);
	const profitGrowth = financialExpired
		? null
		: growth(company.operatingProfit, company.previousOperatingProfit);
	const budget = filters.budgetUsd ?? filters.budgetYen ?? 100_000;
	const budgetCost = filters.budgetUsd !== undefined ? nativeCost : costYen;
	const isFinancial =
		market === 'US'
			? company.sector !== null && Number(company.sector) >= 6000 && Number(company.sector) <= 6799
			: ['7050', '7100', '7150', '7200'].includes(company.sector ?? '');
	const equityMinimum =
		!financialExpired && !isFinancial && company.peerEquity && company.peerEquity.count >= 10
			? Math.max(0.4, company.peerEquity.median)
			: null;
	const perMaximum =
		company.peerPer && company.peerPer.count >= 10 ? company.peerPer.median * 0.8 : null;
	const trend =
		close !== null && close > 0 && company.average25 !== null && company.priorAverage25 !== null
			? close > company.average25 && company.average25 > company.priorAverage25
			: null;

	function check(
		goal: InsightsGoal,
		value: number | null,
		threshold: number | null,
		passes: boolean | null,
		reason: string
	): InsightsCheck {
		return {
			goal,
			state: passes === null ? 'unknown' : passes ? 'match' : 'excluded',
			evidenceId: `${snapshot.id}:${company.id}:${goal}`,
			value,
			threshold,
			reason: passes === null ? reason : null
		};
	}

	const checksByGoal = {
		B: check(
			'B',
			budgetCost,
			budget,
			withinBudget(filters.budgetUsd !== undefined ? native : yen, budget),
			nativeCost === null ? 'price_missing' : snapshot.fx ? 'fx_stale' : 'fx_missing'
		),
		D: check(
			'D',
			trailingYield,
			0.03,
			trailingYield === null ? null : trailingYield >= 0.03,
			nativeCost === null
				? 'price_missing'
				: financialExpired && market === 'JP'
					? 'financial_period_stale'
					: 'dividend_missing'
		),
		G: check(
			'G',
			revenueGrowth === null || profitGrowth === null
				? null
				: Math.min(revenueGrowth, profitGrowth),
			0.05,
			revenueGrowth === null || profitGrowth === null
				? null
				: revenueGrowth >= 0.05 && profitGrowth >= 0.05,
			financialExpired ? 'financial_period_stale' : 'financial_comparison_unavailable'
		),
		F: check(
			'F',
			company.equityRatio,
			equityMinimum,
			equityMinimum === null || company.equityRatio === null
				? null
				: company.equityRatio >= equityMinimum,
			financialExpired
				? 'financial_period_stale'
				: isFinancial
					? 'financial_sector'
					: company.equityRatio === null
						? 'equity_missing'
						: 'peer_equity_unavailable'
		),
		V: check(
			'V',
			company.per,
			perMaximum,
			nativeCost === null || perMaximum === null || company.per === null || company.per <= 0
				? null
				: company.per <= perMaximum,
			nativeCost === null
				? 'price_missing'
				: company.per === null || company.per <= 0
					? 'per_unavailable'
					: 'peer_per_unavailable'
		),
		T: check('T', close, company.average25, trend, 'adjusted_history_incomplete')
	};
	return {
		company,
		checks: filters.goals.map((goal) => checksByGoal[goal]),
		nativeCost,
		costYen,
		trailingYield,
		change,
		shares,
		currency,
		fx,
		dividendBasis: market === 'JP' ? 'last_fy' : 'ex_date_12m',
		revenueGrowth,
		profitGrowth
	};
}

export function searchInsights(snapshot: InsightsSnapshot, filters: InsightsFilters) {
	const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
	const q = normalize(filters.q ?? '');
	const relevance = new Map<string, number>();
	const cohort = snapshot.companies.filter((company) => {
		if (filters.venue && company.venue !== filters.venue) return false;
		if (filters.sector && company.sector !== filters.sector) return false;
		if (!q) return true;
		const code = normalize(company.code);
		const name = normalize(company.name);
		const shortCode =
			snapshot.market === 'JP' && code.length === 5 && code.endsWith('0')
				? code.slice(0, -1)
				: code;
		if (code === q) relevance.set(company.id, 0);
		else if (shortCode === q) relevance.set(company.id, 1);
		else if (name.startsWith(q)) relevance.set(company.id, 2);
		else if (code.includes(q) || name.includes(q)) relevance.set(company.id, 3);
		else return false;
		return true;
	});
	const counts = { total: cohort.length, matched: 0, excluded: 0, unknown: 0 };
	const unknownByGoal: Partial<Record<InsightsGoal, number>> = {};
	const relaxations: Partial<Record<InsightsGoal, number>> = {};
	const items: ReturnType<typeof evaluateInsights>[] = [];
	for (const company of cohort) {
		const item = evaluateInsights(snapshot, company, filters);
		const blocking = item.checks.filter(({ state }) => state !== 'match');
		for (const check of blocking) {
			if (check.state === 'unknown')
				unknownByGoal[check.goal] = (unknownByGoal[check.goal] ?? 0) + 1;
		}
		if (blocking.length === 1) {
			const goal = blocking[0]!.goal;
			relaxations[goal] = (relaxations[goal] ?? 0) + 1;
		}
		if (item.checks.some((entry) => entry.state === 'excluded')) counts.excluded++;
		else if (item.checks.some((entry) => entry.state === 'unknown')) counts.unknown++;
		else {
			items.push(item);
			counts.matched++;
		}
	}

	function sortValue(item: (typeof items)[number]) {
		switch (filters.sort) {
			case 'cost_asc':
				return filters.budgetUsd !== undefined ? item.nativeCost : item.costYen;
			case 'yield_desc':
				return item.trailingYield === null ? null : -item.trailingYield;
			case 'change_desc':
				return item.change === null ? null : -item.change;
			default:
				return null;
		}
	}

	items.sort((a, b) => {
		const left = sortValue(a);
		const right = sortValue(b);
		if (left !== right) {
			if (left === null) return 1;
			if (right === null) return -1;
			return left - right;
		}
		if (q && (filters.sort === undefined || filters.sort === 'code_asc')) {
			const difference = relevance.get(a.company.id)! - relevance.get(b.company.id)!;
			if (difference !== 0) return difference;
		}
		return (
			a.company.code.localeCompare(b.company.code, 'en') ||
			a.company.id.localeCompare(b.company.id, 'en')
		);
	});
	for (const goal of filters.goals) {
		const additional = relaxations[goal];
		if (additional !== undefined) relaxations[goal] = counts.matched + additional;
	}
	return { counts, items, unknownByGoal, relaxations };
}

type Breadth = 'insufficient' | 'flat' | 'broad' | 'more' | 'half' | 'around40' | 'few';

export function classifyInsightsBreadth(
	target: number,
	comparable: number,
	rising: number,
	flat: number
): Breadth {
	if (target === 0 || comparable === 0 || comparable * 10 < target * 9) return 'insufficient';
	if (flat * 2 >= comparable) return 'flat';
	if (rising * 100 >= comparable * 65) return 'broad';
	if (rising * 100 >= comparable * 55) return 'more';
	if (rising * 100 >= comparable * 45) return 'half';
	if (rising * 100 >= comparable * 35) return 'around40';
	return 'few';
}

export function summarizeInsights(snapshot: InsightsSnapshot) {
	let rising = 0;
	let falling = 0;
	let flat = 0;
	let unclassified = 0;
	const sectors = new Map<
		string,
		{ code: string; name: string; target: number; returns: number[] }
	>();
	const changes: number[] = [];
	const volumeActivity: number[] = [];
	const volatility20: number[] = [];
	const relativeStrength: number[] = [];
	const trendChanges = { up: 0, down: 0, none: 0, unknown: 0 };
	let near52WeekHighCount = 0;
	let near52WeekHighEligible = 0;
	let aboveSma25Count = 0;
	let aboveSma25Eligible = 0;
	for (const company of snapshot.companies) {
		const change = priceChange(company);
		if (change !== null) {
			changes.push(change);
			if (change > 0) rising++;
			else if (change < 0) falling++;
			else flat++;
		}
		if (
			company.averageVolume5 !== null &&
			company.averageVolume5 !== undefined &&
			Number.isFinite(company.averageVolume5) &&
			company.averageVolume5 >= 0 &&
			company.priorAverageVolume25 !== null &&
			company.priorAverageVolume25 !== undefined &&
			Number.isFinite(company.priorAverageVolume25) &&
			company.priorAverageVolume25 > 0
		)
			volumeActivity.push(company.averageVolume5 / company.priorAverageVolume25);
		if (
			company.volatility20 !== null &&
			company.volatility20 !== undefined &&
			Number.isFinite(company.volatility20) &&
			company.volatility20 >= 0
		)
			volatility20.push(company.volatility20);
		if (
			company.benchmarkRelativeChange !== null &&
			company.benchmarkRelativeChange !== undefined &&
			Number.isFinite(company.benchmarkRelativeChange)
		)
			relativeStrength.push(company.benchmarkRelativeChange);
		if (company.trendChanged === 'up') trendChanges.up++;
		else if (company.trendChanged === 'down') trendChanges.down++;
		else if (company.trendChanged === 'none') trendChanges.none++;
		else trendChanges.unknown++;
		if (
			company.close !== null &&
			Number.isFinite(company.close) &&
			company.close > 0 &&
			company.high52Week != null &&
			Number.isFinite(company.high52Week) &&
			company.high52Week >= company.close
		) {
			near52WeekHighEligible++;
			if (company.close / company.high52Week >= 0.95) near52WeekHighCount++;
		}
		if (
			company.close !== null &&
			Number.isFinite(company.close) &&
			company.close > 0 &&
			company.average25 != null &&
			Number.isFinite(company.average25) &&
			company.average25 > 0
		) {
			aboveSma25Eligible++;
			if (company.close > company.average25) aboveSma25Count++;
		}
		const sectorName = insightsSectorName(snapshot.market, company.sector, company.sectorName);
		if (!company.sector || !sectorName) {
			unclassified++;
			continue;
		}
		const sector = sectors.get(company.sector) ?? {
			code: company.sector,
			name: sectorName,
			target: 0,
			returns: []
		};
		sector.target++;
		if (change !== null) sector.returns.push(change);
		sectors.set(company.sector, sector);
	}
	const ranked = Array.from(sectors.values())
		.filter(
			(sector) => sector.returns.length >= 10 && sector.returns.length * 10 >= sector.target * 9
		)
		.map(({ code, name, target, returns }) => {
			returns.sort((a, b) => a - b);
			const mid = Math.floor(returns.length / 2);
			const median = returns.length % 2 ? returns[mid] : (returns[mid - 1] + returns[mid]) / 2;
			return { code, name, target, comparable: returns.length, median };
		})
		.sort((a, b) => b.median - a.median || a.code.localeCompare(b.code, 'en'));

	const comparable = rising + falling + flat;
	const target = snapshot.companies.length;
	const average = (values: readonly number[]) =>
		values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
	const top = ranked.length < 2 ? [] : ranked.slice(0, Math.min(3, Math.ceil(ranked.length / 2)));
	const bottom = ranked
		.slice(top.length)
		.sort((a, b) => a.median - b.median || a.code.localeCompare(b.code, 'en'))
		.slice(0, ranked.length < 2 ? 0 : 3);
	return {
		market: snapshot.market,
		scope: snapshot.scope,
		snapshotId: snapshot.id,
		session: snapshot.session,
		timeZone: snapshot.timeZone,
		cutoff: snapshot.cutoff,
		status: 'ready' as const,
		ruleVersion: insightsRuleVersion,
		benchmark: snapshot.benchmark,
		coverage: {
			target,
			comparable,
			rising,
			falling,
			flat,
			unknown: target - comparable,
			unclassified
		},
		equalWeightedChange: {
			value: average(changes),
			comparable: changes.length,
			missing: target - changes.length
		},
		indicators: {
			volumeActivity: {
				value: average(volumeActivity),
				comparable: volumeActivity.length,
				missing: target - volumeActivity.length
			},
			volatility20: {
				value: average(volatility20),
				comparable: volatility20.length,
				missing: target - volatility20.length
			},
			benchmarkRelativeChange: {
				value: average(relativeStrength),
				comparable: relativeStrength.length,
				missing: target - relativeStrength.length
			}
		},
		trendChanges: { ...trendChanges },
		near52WeekClosingHigh: {
			count: near52WeekHighCount,
			eligible: near52WeekHighEligible,
			missing: target - near52WeekHighEligible,
			threshold: 0.95
		},
		aboveSma25: {
			count: aboveSma25Count,
			eligible: aboveSma25Eligible,
			missing: target - aboveSma25Eligible
		},
		risingRatio: comparable ? rising / comparable : null,
		breadth:
			snapshot.scope === 'imported'
				? ('insufficient' as const)
				: classifyInsightsBreadth(target, comparable, rising, flat),
		top: snapshot.scope === 'imported' ? [] : top,
		bottom: snapshot.scope === 'imported' ? [] : bottom
	};
}
