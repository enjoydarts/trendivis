import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InsightsCompany, InsightsSnapshot } from '@trendivis/contracts';
import {
	adjustInsightsCloses,
	classifyInsightsBreadth,
	evaluateInsights,
	insightsPeerMetrics,
	insightsPriceWindow,
	insightsUsdDividends,
	searchInsights,
	summarizeInsights
} from './insights.ts';
import { insightsSectorName } from './insights-sectors.ts';

const company: InsightsCompany = {
	id: 'example',
	code: 'TEST',
	name: 'Example',
	venue: 'NYSE',
	sector: '3569',
	sectorName: 'Machinery',
	close: 120,
	previousAdjustedClose: 120,
	dividendPerShare: 3.6,
	revenue: 108,
	previousRevenue: 100,
	operatingProfit: 9,
	previousOperatingProfit: 10,
	equityRatio: 0.4,
	peerEquity: { median: 0.39, count: 10 },
	per: 12,
	peerPer: { median: 15, count: 10 },
	average25: 117,
	priorAverage25: 110,
	chart: []
};

const us: InsightsSnapshot = {
	market: 'US',
	id: 'demo-us',
	session: '2026-12-11',
	timeZone: 'America/New_York',
	cutoff: '2026-12-11T21:50:00Z',
	companies: [company],
	fx: { rate: 150, date: '2026-12-11', revisionId: 'fx-1' },
	benchmark: null
};

const jp: InsightsSnapshot = {
	...us,
	market: 'JP',
	id: 'demo-jp',
	timeZone: 'Asia/Tokyo',
	fx: null,
	companies: []
};

test('the sector report displays names for previously stored JP classification codes', () => {
	const groups = [
		{ code: '5250', close: 103 },
		{ code: '7050', close: 98 }
	];
	const snapshot = {
		...jp,
		companies: groups.flatMap(({ code, close }) =>
			Array.from({ length: 10 }, (_, index) => ({
				...company,
				id: `${code}-${index}`,
				sector: code,
				sectorName: `S33 ${code}`,
				close,
				previousAdjustedClose: 100
			}))
		)
	};
	const summary = summarizeInsights(snapshot);
	assert.equal(summary.top[0]?.name, '情報・通信業');
	assert.equal(summary.bottom[0]?.name, '銀行業');
	assert.equal(insightsSectorName('US', '3571', 'SIC 3571'), null);
	assert.equal(insightsSectorName('US', '3571', 'Computer Hardware'), 'Computer Hardware');
});

test('search reports visible data gaps and the exact result of removing one condition', () => {
	const missingDividend = { ...company, id: 'no-dividend-data', dividendPerShare: null };
	const aboveBudget = { ...company, id: 'above-budget', close: 121, dividendPerShare: 4 };
	const result = searchInsights(
		{ ...us, companies: [company, missingDividend, aboveBudget] },
		{
			goals: ['B', 'D'],
			budgetUsd: 120
		}
	);
	assert.deepEqual(result.counts, { total: 3, matched: 1, excluded: 1, unknown: 1 });
	assert.deepEqual(result.unknownByGoal, { D: 1 });
	assert.deepEqual(result.relaxations, { B: 2, D: 2 });
});

test('A01–A03: market breadth uses comparable issues and includes rule boundaries', () => {
	assert.equal(classifyInsightsBreadth(3700, 3600, 2160, 180), 'more');
	assert.equal(classifyInsightsBreadth(100, 89, 60, 0), 'insufficient');
	assert.equal(classifyInsightsBreadth(100, 90, 60, 0), 'broad');
	assert.equal(classifyInsightsBreadth(0, 0, 0, 0), 'insufficient');
	for (const [rising, expected] of [
		[34, 'few'],
		[35, 'around40'],
		[45, 'half'],
		[55, 'more'],
		[65, 'broad']
	] as const) {
		assert.equal(classifyInsightsBreadth(100, 100, rising, 0), expected);
	}
	assert.equal(classifyInsightsBreadth(100, 100, 35, 50), 'flat');
	const summary = summarizeInsights({
		...jp,
		companies: [
			{ ...company, close: 121 },
			{ ...company, id: 'unknown', close: null }
		]
	});
	assert.equal(summary.risingRatio, 1);
	assert.equal(summary.coverage.unknown, 1);
	assert.equal(summary.breadth, 'insufficient');
	assert.deepEqual(summary.equalWeightedChange, {
		value: 1 / 120,
		comparable: 1,
		missing: 1
	});
});

test('market aggregates expose indicator coverage and keep neutral or missing states distinct', () => {
	const snapshot = {
		...jp,
		scope: 'imported' as const,
		companies: [
			{
				...company,
				id: 'a',
				close: 95,
				previousAdjustedClose: 100,
				average25: 90,
				averageVolume5: 200,
				priorAverageVolume25: 100,
				volatility20: 0.2,
				benchmarkRelativeChange: 0.03,
				trendChanged: 'none' as const,
				high52Week: 100
			},
			{
				...company,
				id: 'b',
				close: 100,
				previousAdjustedClose: null,
				average25: null,
				averageVolume5: null,
				priorAverageVolume25: 100,
				volatility20: null,
				benchmarkRelativeChange: null,
				trendChanged: null,
				high52Week: null
			}
		]
	};
	const summary = summarizeInsights(snapshot);
	assert.deepEqual(summary.equalWeightedChange, { value: -0.05, comparable: 1, missing: 1 });
	assert.deepEqual(summary.indicators.volumeActivity, { value: 2, comparable: 1, missing: 1 });
	assert.deepEqual(summary.indicators.volatility20, { value: 0.2, comparable: 1, missing: 1 });
	assert.deepEqual(summary.indicators.benchmarkRelativeChange, {
		value: 0.03,
		comparable: 1,
		missing: 1
	});
	assert.deepEqual(summary.trendChanges, { up: 0, down: 0, none: 1, unknown: 1 });
	assert.deepEqual(summary.near52WeekClosingHigh, {
		count: 1,
		eligible: 1,
		missing: 1,
		threshold: 0.95
	});
	assert.deepEqual(summary.aboveSma25, { count: 1, eligible: 1, missing: 1 });
	assert.equal(summary.breadth, 'insufficient');
});

test('local lot cost, normalized split comparison and six-goal missingness', () => {
	const local = { ...company, close: 800, previousAdjustedClose: 800, dividendPerShare: 28 };
	const view = evaluateInsights(jp, local, {
		goals: ['B', 'D', 'G', 'F', 'V', 'T'],
		budgetYen: 80_000
	});
	assert.equal(view.nativeCost, 80_000);
	assert.equal(view.change, 0);
	assert.equal(view.trailingYield, 0.035);
	assert.deepEqual(
		view.checks.slice(0, 5).map((entry) => entry.state),
		['match', 'match', 'excluded', 'match', 'match']
	);
	const missing = evaluateInsights(
		jp,
		{
			...local,
			dividendPerShare: null,
			peerPer: { median: 15, count: 9 },
			average25: null
		},
		{ goals: ['B', 'D', 'V', 'T'] }
	);
	assert.deepEqual(
		missing.checks.map((entry) => entry.state),
		['match', 'unknown', 'unknown', 'unknown']
	);
	const zero = evaluateInsights(jp, { ...local, dividendPerShare: 0 }, { goals: ['D'] });
	assert.equal(zero.checks[0].state, 'excluded');
});

test('A07: peer statistics count unique issuers in the same sector and omit the subject issuer', () => {
	const own = { ...company, issuerId: 'subject', per: 12 };
	const peers = Array.from({ length: 10 }, (_, index) => ({
		...company,
		id: `peer-${index}`,
		code: `P${index}`,
		issuerId: `issuer-${index}`,
		per: 10.5 + index
	}));
	const rivalListing = { ...own, id: 'alternative-share-class', code: 'TEST.B', per: 45 };
	const sameIssuer = { ...peers[0], id: 'same-issuer', code: 'Z', per: 40 };
	const missingIssuer = { ...company, id: 'unidentified', per: 40 };
	const group = [own, ...peers, rivalListing, sameIssuer, missingIssuer];
	const compare = insightsPeerMetrics(group, 'per');
	assert.deepEqual(compare.get(own.id), { count: 10, median: 15 });
	assert.deepEqual(compare.get(rivalListing.id), { count: 10, median: 15 });
	assert.equal(compare.get(missingIssuer.id), null);
});

test('A08: a missing chart session prevents momentum without replacing the latest prior close', () => {
	const chart = Array.from({ length: 30 }, (_, index) => ({
		date: new Date(Date.UTC(2026, 10, index + 1)).toISOString().slice(0, 10),
		close: (100 + index) as number | null
	}));
	assert.deepEqual(insightsPriceWindow(chart), {
		previousAdjustedClose: 128,
		average25: 117,
		priorAverage25: 112
	});
	chart[12].close = null;
	assert.deepEqual(insightsPriceWindow(chart), {
		previousAdjustedClose: 128,
		average25: null,
		priorAverage25: null
	});
	assert.equal(insightsPriceWindow(chart.slice(0, 29)).average25, null);
});

test('A18–A19: FX shifts the yen threshold independently of local price and yield', () => {
	const filters = { goals: ['B', 'D'] as const, budgetYen: 18_000 };
	const view = evaluateInsights(us, company, { ...filters, goals: [...filters.goals] });
	assert.equal(view.nativeCost, 120);
	assert.equal(view.costYen, 18_000);
	assert.deepEqual(
		view.checks.map((entry) => entry.state),
		['match', 'match']
	);
	const shifted = { ...us, fx: { rate: 151, date: '2026-12-11', revisionId: 'fx-2' } };
	assert.equal(
		searchInsights(shifted, { ...filters, goals: [...filters.goals] }).counts.excluded,
		1
	);
	const stale = { ...us, fx: { rate: 150, date: '2026-12-07', revisionId: 'old' } };
	const staleView = evaluateInsights(stale, company, { ...filters, goals: [...filters.goals] });
	assert.equal(staleView.costYen, null);
	assert.equal(staleView.nativeCost, 120);
	assert.equal(staleView.checks[0].reason, 'fx_stale');
	assert.equal(staleView.checks[1].state, 'match');
	assert.equal(searchInsights(stale, { goals: ['B'], budgetUsd: 120 }).counts.matched, 1);
});

test('yen budgets compare decimal prices without discarding fractional yen', () => {
	const boundary = evaluateInsights(
		jp,
		{ ...company, close: 1.1 },
		{ goals: ['B'], budgetYen: 110 }
	);
	assert.equal(boundary.nativeCost, 110);
	assert.equal(boundary.checks[0].state, 'match');
	const fractional = evaluateInsights(
		us,
		{ ...company, close: 120.002 },
		{ goals: ['B'], budgetYen: 18_000 }
	);
	assert.equal(fractional.costYen, 18_000.3);
	assert.equal(fractional.checks[0].state, 'excluded');
});

test('A20–A21: normalize raw prices and USD dividends once and use the correct ex-date boundaries', () => {
	const splits = [{ session: '2026-12-11', priceFactor: 0.25 }];
	const chart = adjustInsightsCloses(
		[
			{ date: '2026-12-09', close: null },
			{ date: '2026-12-10', close: 480 },
			{ date: '2026-12-11', close: 120 }
		],
		splits,
		us.session
	);
	assert.deepEqual(
		chart.map(({ close }) => close),
		[null, 120, 120]
	);
	const events = ['2025-12-11', '2025-12-12', '2026-12-11', '2026-12-14'].map((exDate) => ({
		id: exDate,
		exDate,
		currency: 'USD',
		amount: 1
	}));
	const input = {
		session: us.session,
		coveredFrom: '2025-12-12',
		coveredThrough: us.session,
		events,
		splits
	};
	assert.equal(insightsUsdDividends(input), 1.25);
	assert.equal(insightsUsdDividends({ ...input, coveredFrom: '2025-12-13' }), null);
	assert.equal(insightsUsdDividends({ ...input, events: [...events, events[1]] }), null);
	assert.equal(
		insightsUsdDividends({
			...input,
			events: [...events, { ...events[1], id: 'mixed', currency: 'CAD' }]
		}),
		null
	);
	assert.equal(insightsUsdDividends({ ...input, events: [] }), 0);
});

test('combined conditions count known exclusions before unknowns', () => {
	const snapshot = {
		...us,
		companies: [
			company,
			{ ...company, id: 'outside', close: 121, dividendPerShare: null },
			{ ...company, id: 'unknown', dividendPerShare: null }
		]
	};
	assert.deepEqual(searchInsights(snapshot, { goals: ['B', 'D'], budgetYen: 18_000 }).counts, {
		total: 3,
		matched: 1,
		excluded: 1,
		unknown: 1
	});
});

test('code and company searches normalize the query and rank the official and short codes first', () => {
	const companies = [
		{ ...company, id: 'text-prefix', code: '01000', name: '1234 製作所' },
		{ ...company, id: 'text-partial', code: '02000', name: '会社 1234' },
		{ ...company, id: 'short', code: '12340' },
		{ ...company, id: 'exact', code: '1234' }
	];
	const result = searchInsights({ ...jp, companies }, { goals: [], q: '　１２３４　' });
	assert.deepEqual(
		result.items.map(({ company }) => company.id),
		['exact', 'short', 'text-prefix', 'text-partial']
	);
});
