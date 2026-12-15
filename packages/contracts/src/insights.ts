export type InsightsMarket = 'JP' | 'US';
export const insightsGoals = ['B', 'D', 'G', 'F', 'V', 'T'] as const;
export type InsightsGoal = (typeof insightsGoals)[number];
export const insightsSorts = ['code_asc', 'cost_asc', 'yield_desc', 'change_desc'] as const;
export const insightsRuleVersion = 'rules-jpus-v1';

export interface InsightsFilters {
	q?: string;
	goals: InsightsGoal[];
	budgetYen?: number;
	budgetUsd?: number;
	venue?: string;
	sector?: string;
	sort?: (typeof insightsSorts)[number];
}

export interface InsightsPeerMetric {
	count: number;
	median: number;
}

export interface InsightsCompany {
	id: string;
	issuerId?: string;
	code: string;
	name: string;
	/** Verified issuer website hostname when supplied by an approved source. */
	officialDomain?: string;
	venue: string;
	sector: string | null;
	sectorName: string | null;
	close: number | null;
	previousAdjustedClose: number | null;
	dividendPerShare: number | null;
	revenue: number | null;
	previousRevenue: number | null;
	operatingProfit: number | null;
	previousOperatingProfit: number | null;
	equityRatio: number | null;
	peerEquity: InsightsPeerMetric | null;
	per: number | null;
	peerPer: InsightsPeerMetric | null;
	average25: number | null;
	priorAverage25: number | null;
	/** Metrics derived from the captured daily bars; absent on older snapshots. */
	averageVolume5?: number | null;
	priorAverageVolume25?: number | null;
	/** Current session volume divided by the previous 20 completed sessions' average. */
	volumeRatio20?: number | null;
	/** Five session close return, as a fraction. */
	return5d?: number | null;
	/** Five session change in the 25 session simple moving average, as a fraction. */
	sma25Change5d?: number | null;
	/** SMA5/SMA25 cross in the last five sessions; null means the history is insufficient. */
	trendCross5x25?: 'up' | 'down' | 'none' | null;
	volatility20?: number | null;
	trendChanged?: 'up' | 'down' | 'none' | null;
	benchmarkRelativeChange?: number | null;
	/** Highest split-adjusted close across all expected sessions in the trailing 52 calendar weeks. */
	high52Week?: number | null;
	financialPeriod?: string;
	disclosureId?: string;
	chart: { date: string; close: number | null }[];
}

export interface InsightsSnapshot {
	market: InsightsMarket;
	scope?: 'full' | 'imported';
	id: string;
	session: string;
	timeZone: 'Asia/Tokyo' | 'America/New_York';
	cutoff: string;
	companies: InsightsCompany[];
	fx: { rate: number; date: string; revisionId: string } | null;
	benchmark: { name: string; change: number | null } | null;
}

export interface InsightsCheck {
	goal: InsightsGoal;
	state: 'match' | 'excluded' | 'unknown';
	evidenceId: string;
	value: number | null;
	threshold: number | null;
	reason: string | null;
}
