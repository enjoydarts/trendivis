import type {
	ChartPoint,
	Direction,
	Instrument,
	Market,
	MarketFilter,
	Outcome,
	OutcomeSummary,
	Signal
} from '@trendivis/contracts';

export type SignalRow = Signal & { instrument: Instrument };

export interface MarketStatus {
	market: Market;
	session: string;
	asOf: string;
	timezone: string;
	monitored: number;
	succeeded: number;
	stale: number;
	bullish: number;
	bearish: number;
	unchanged: number;
	pages: number;
}

export interface DashboardData {
	market: MarketFilter;
	markets: MarketStatus[];
	signals: SignalRow[];
	strongCount: number;
	runId: string | null;
}

export interface SignalFilters {
	market: MarketFilter;
	direction: Direction | 'all';
	minScore: number;
	sort: 'score' | 'newest';
	from: string;
	to: string;
	rule: string;
	strong: boolean;
}

export interface SignalListData {
	signals: SignalRow[];
	filters: SignalFilters;
	nextCursor: string | null;
}

export interface SignalDetailData {
	signal: SignalRow;
	daily: ChartPoint[];
	weekly: ChartPoint[];
	monthly: ChartPoint[];
	outcomes: Outcome[];
	outcomeSummary: OutcomeSummary;
}
