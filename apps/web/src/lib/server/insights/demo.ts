import type { InsightsCompany, InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import {
	adjustInsightsCloses,
	insightsPeerMetrics,
	insightsPriceWindow,
	insightsUsdDividends
} from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';

const session = '2026-12-11';
const sessions = {
	JP: exchangeSessions('JP', '2025-12-12', session)!,
	US: exchangeSessions('US', '2025-12-12', session)!
};

function priceHistory(market: InsightsMarket, close: number, trend: number, incomplete: boolean) {
	return sessions[market].map(({ date }, index, calendar) => {
		const age = calendar.length - 1 - index;
		const value = Math.round((close - trend * age + Math.sin(age) * close * 0.003) * 100) / 100;
		return { date, close: age === 20 && incomplete ? null : value };
	});
}

function demoCompany(market: InsightsMarket, index: number): InsightsCompany {
	const jp = market === 'JP';
	const primary = index === 0;
	const secondary = index === 12;
	const sector = index < 12 ? 0 : 1;
	const groupIndex = index % 12;
	const close = primary
		? jp
			? 800
			: 120
		: secondary
			? jp
				? 960
				: 144
			: jp
				? 670 + groupIndex * 77 + sector * 80
				: 88 + groupIndex * 31 + sector * 20;
	const trend = (groupIndex < 8 ? 1 : -1) * close * 0.002;
	const rawChart = priceHistory(market, close, trend, groupIndex === 10);
	const direction = groupIndex >= (sector ? (jp ? 5 : 7) : 10) ? -1 : groupIndex === 3 ? 0 : 1;
	const dayChange = direction * (0.002 + (groupIndex % 5) * 0.004);
	const splits = !jp && index === 13 ? [{ session, priceFactor: 0.25 }] : [];
	if (splits.length) {
		for (const point of rawChart.slice(0, -1)) {
			if (point.close !== null) point.close *= 4;
		}
	}
	rawChart[rawChart.length - 2].close =
		groupIndex === 11 ? null : splits.length ? close * 4 : close / (1 + dayChange);
	const chart = adjustInsightsCloses(rawChart, splits, session);
	const previousRevenue = jp ? 10_000_000_000 : 1_000_000_000;
	const previousOperatingProfit = previousRevenue / 10;
	const expectedDividend = primary
		? jp
			? 28
			: 3.6
		: secondary
			? jp
				? 30
				: 4.5
			: groupIndex === 5
				? null
				: groupIndex === 6
					? 0
					: close * 0.021;
	const dividendPerShare = jp
		? expectedDividend
		: insightsUsdDividends({
				session,
				coveredFrom: '2025-12-12',
				coveredThrough: expectedDividend === null ? '2026-12-10' : session,
				splits,
				events: expectedDividend
					? ['2026-03-10', '2026-06-10', '2026-09-10', '2026-12-10'].map((exDate) => ({
							id: exDate,
							exDate,
							amount: expectedDividend / (splits.length ? 1 : 4),
							currency: 'USD'
						}))
					: []
			});
	return {
		id: `demo-${market.toLowerCase()}-${primary ? 'a' : index + 1}`,
		issuerId: `demo-${market.toLowerCase()}-issuer-${index + 1}`,
		code: jp
			? `${7001 + index}`
			: primary
				? 'MPLH'
				: secondary
					? 'CEDW'
					: `TV${String.fromCharCode(65 + index)}`,
		name: primary
			? jp
				? '蒼波部品'
				: 'Maple Harbor'
			: secondary
				? jp
					? '木立包装'
					: 'Cedar Wharf'
				: jp
					? `架空${sector ? '食品' : '機器'} ${7001 + index}`
					: `Demo ${sector ? 'Foods' : 'Machinery'} ${index + 1}`,
		venue: jp
			? index % 3 === 0
				? 'Prime'
				: index % 3 === 1
					? 'Standard'
					: 'Growth'
			: index % 2 === 0
				? 'NYSE'
				: 'Nasdaq',
		sector: jp ? ['3600', '3050'][sector] : ['3569', '2099'][sector],
		sectorName: jp ? ['機械', '食料品'][sector] : ['Industrial machinery', 'Food products'][sector],
		close,
		dividendPerShare,
		revenue: previousRevenue * 1.08,
		previousRevenue,
		operatingProfit: previousOperatingProfit * (primary && jp ? 0.9 : 1 + groupIndex * 0.012),
		previousOperatingProfit,
		equityRatio: 0.32 + groupIndex * 0.026,
		peerEquity: null,
		per: primary ? 12 : 14 + groupIndex / 2,
		peerPer: null,
		...insightsPriceWindow(chart),
		financialPeriod: jp ? '2026-03-31' : '2025-12-31',
		disclosureId: `demo-${market.toLowerCase()}-fy-${index + 1}`,
		chart
	};
}

function demoSnapshot(market: InsightsMarket): InsightsSnapshot {
	const jp = market === 'JP';
	const companies = Array.from({ length: 24 }, (_, index) => demoCompany(market, index));
	const ratios = insightsPeerMetrics(companies, 'equityRatio');
	const multiples = insightsPeerMetrics(companies, 'per');
	for (const company of companies) {
		company.peerEquity = ratios.get(company.id) ?? null;
		company.peerPer = multiples.get(company.id) ?? null;
	}
	return {
		market,
		id: jp ? 'demo-jp-20261211-r1' : 'demo-us-20261211-r2',
		session,
		timeZone: jp ? 'Asia/Tokyo' : 'America/New_York',
		cutoff: jp ? '2026-12-11T16:20:00Z' : '2026-12-11T21:50:00Z',
		companies,
		fx: jp ? null : { rate: 150, date: session, revisionId: 'demo-fx-1' },
		benchmark: jp ? { name: 'TOPIX', change: 0.0082 } : { name: 'S&P 500', change: -0.0035 }
	};
}

export const demoMarkets = { JP: demoSnapshot('JP'), US: demoSnapshot('US') };
