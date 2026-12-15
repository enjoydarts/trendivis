import type {
	InsightsCheck,
	InsightsCompany,
	InsightsGoal,
	InsightsMarket,
	InsightsSnapshot
} from '@trendivis/contracts';

export type { InsightsGoal } from '@trendivis/contracts';
export type InsightsMarketChoice = InsightsMarket | 'ALL';
export type InsightsSort = 'code_asc' | 'cost_asc' | 'yield_desc' | 'change_desc';

const japaneseVenues: Record<string, string> = {
	'0111': 'プライム',
	'0112': 'スタンダード',
	'0113': 'グロース',
	Prime: 'プライム',
	Standard: 'スタンダード',
	Growth: 'グロース'
};

export function marketVenueLabel(market: InsightsMarket, venue: string) {
	return market === 'JP' && Object.hasOwn(japaneseVenues, venue) ? japaneseVenues[venue] : venue;
}

export type GoalCheck = InsightsCheck;
export type InsightCompany = InsightsCompany;
export type InsightSnapshot = InsightsSnapshot;
type EvaluatedCompany = ReturnType<typeof import('@trendivis/core').evaluateInsights>;
export type InsightCompanyResult = Omit<EvaluatedCompany, 'company'> & {
	company: Omit<EvaluatedCompany['company'], 'peerEquity' | 'peerPer' | 'chart'> & {
		peerEquity: number | null;
		peerPer: number | null;
		chart: { session: string; close: number | null }[];
	};
	market: InsightsMarket;
	snapshotId: string;
};

export type InsightCounts = { total: number; matched: number; excluded: number; unknown: number };

export type InsightGroup = {
	market: InsightsMarket;
	snapshot: InsightSnapshot;
	counts: InsightCounts;
	unknownByGoal?: Partial<Record<InsightsGoal, number>>;
	relaxations?: Partial<Record<InsightsGoal, number>>;
	items: InsightCompanyResult[];
};

export const goalNames: Record<InsightsGoal, string> = {
	B: '予算',
	D: '配当実績',
	G: '売上と利益',
	F: '財務の安定度',
	V: '株価の水準',
	T: '上昇傾向'
};

export const goalQuestions: Record<InsightsGoal, string> = {
	B: '日本は100株、米国は1株でいくら？',
	D: 'どれくらい配当を出した？',
	G: '売上も営業利益も伸びた？',
	F: '同業の中で自己資本は厚い？',
	V: '利益に対して株価は同業より低い？',
	T: '最近の株価は上向いている？'
};

export function formatCurrency(
	value: number | null | undefined,
	currency = 'JPY',
	locale = 'ja-JP'
) {
	if (value === null || value === undefined || !Number.isFinite(value)) return '未取得';
	return new Intl.NumberFormat(locale, {
		style: 'currency',
		currency,
		maximumFractionDigits: currency === 'JPY' ? 0 : 2
	}).format(value);
}

export function formatPercent(value: number | null | undefined, locale = 'ja-JP') {
	if (value === null || value === undefined || !Number.isFinite(value)) return '未取得';
	return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value * 100)}%`;
}

export function formatChange(value: number | null | undefined, locale = 'ja-JP') {
	if (value === null || value === undefined || !Number.isFinite(value)) return '比較できません';
	const percent = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
		Math.abs(value * 100)
	);
	return `${value > 0 ? '+' : value < 0 ? '−' : ''}${percent}%`;
}
