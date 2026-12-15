export type Market = 'US' | 'JP';
export type MarketFilter = Market | 'all';
export type Asset = 'stock' | 'etf' | 'index' | 'fx' | 'crypto' | 'commodity';
export type PriceBasis = 'raw' | 'split_adjusted' | 'total_return_adjusted';
export type Direction = 'bullish' | 'bearish';

export interface Instrument {
	id: string;
	provider: string;
	symbol: string;
	name: string;
	localizedNames?: Partial<Record<'ja' | 'en', string>>;
	market: Market;
	mic: string;
	currency: string;
	timezone: string;
	asset: Asset;
	/** Source classification fields retained when supplied by J-Quants. */
	jquants?: { prodCat?: string; marketCode?: string; s33Code?: string };
}

export interface Session {
	date: string;
	opensAt?: string;
	closesAt: string;
	weekStart?: boolean;
	weekEnd?: boolean;
	/** Whether this is the first scheduled trading session of its exchange-local month. */
	monthStart?: boolean;
	/** Whether this is the last scheduled trading session of its exchange-local month. */
	monthEnd?: boolean;
}

export interface Bar {
	session: string;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number | null;
	/** Adjustment basis of volume when supplied independently of OHLC. */
	volumeBasis?: 'raw' | 'split_adjusted';
	adjustedClose: number | null;
	/** Price adjustment factor effective on this session, independent of historical adjusted close. */
	adjustment?: {
		factor: number;
		kind: 'none' | 'split' | 'reverse_split' | 'rights_issue' | 'unknown';
	};
	availableAt: string;
	basis: PriceBasis;
	revision: string;
}

export interface Capability {
	history: boolean;
	bulk: boolean;
	news: boolean;
	fundamentals: boolean;
	externalAI: boolean;
	publicDisplay: boolean;
	maxHistoryDays: number | null;
}

export interface MarketDataProvider {
	capabilities(): Promise<Capability>;
	instruments(cursor?: string): Promise<{ items: Instrument[]; cursor?: string }>;
	bars(instrument: Instrument, from: string, to: string): Promise<Bar[]>;
	estimateCalls(operation: string, count: number): number;
}

export interface DailyBatchItem {
	instrument: Instrument;
	bar: Bar;
}

export interface DailyBatchProvider extends MarketDataProvider {
	dailyBatch(
		session: string,
		cursor?: string
	): Promise<{ items: DailyBatchItem[]; cursor?: string }>;
}

export interface Component {
	family: 'trend' | 'momentum' | 'breakout' | 'confirmation' | 'weekly';
	points: number;
	max: number;
	evaluable: boolean;
	evidenceId: string;
	reason: string;
	values: Record<string, number | null>;
	asOf: string;
}

export interface Signal {
	id: string;
	instrumentId: string;
	session: string;
	asOf: string;
	direction: Direction;
	score: number;
	coverage: number;
	ruleVersion: string;
	revision: string;
	components: Component[];
	supersedes?: string;
	strong: boolean;
	notify: boolean;
}

export interface ChartPoint {
	session: string;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number | null;
	sma20: number | null;
	sma50: number | null;
	sma200: number | null;
	rsi14: number | null;
	macd: number | null;
	macdSignal: number | null;
	macdHistogram: number | null;
}

export interface Outcome {
	horizon: 1 | 5 | 20 | 60;
	status: 'pending' | 'complete' | 'missing' | 'censored';
	entrySession: string | null;
	exitSession: string | null;
	returnPct: number | null;
	directionalReturnPct: number | null;
	maePct: number | null;
	mfePct: number | null;
	benchmarkPct: number | null;
}

export interface OutcomeSummary {
	count: number;
	excluded: number;
	pending: number;
	meanPct: number | null;
	medianPct: number | null;
	directionalAccuracy: number | null;
	meanMaePct: number | null;
	meanMfePct: number | null;
	p25Pct: number | null;
	p75Pct: number | null;
	meanBenchmarkExcessPct: number | null;
}

export type { FeatureSnapshot, NormalizedBar, SignalEvent } from './v03.ts';
export * from './insights.ts';
