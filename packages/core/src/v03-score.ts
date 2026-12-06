import type { FeatureSnapshot, Market } from '../../contracts/src/index.ts';

export type V03Direction = 'bull' | 'bear';
export type V03Grade = 'S' | 'A' | 'B' | 'C' | 'D';
export const V03_STRATEGIES = [
	'breakout_20',
	'breakdown_20',
	'trend_follow',
	'golden_dead_cross',
	'pullback',
	'reversal',
	'squeeze',
	'relative_strength',
	'accumulation',
	'momentum',
	'exhaustion'
] as const;
export type V03Strategy = (typeof V03_STRATEGIES)[number];

type ScoreGroup = 'trend' | 'momentum' | 'volume' | 'structure' | 'relative';

export interface V03AnalysisConfig {
	readonly version: string;
	readonly warmup_bars: number;
	readonly markets: Readonly<
		Record<
			Market,
			{ currency: string; sma_cross: readonly [number, number]; min_median_turnover: number }
		>
	>;
	readonly turnover_sessions: number;
	readonly breakout_rvol: number;
	readonly accumulation_rvol: number;
	readonly accumulation_max_change_pct: number;
	readonly trend_adx: number;
	readonly pullback_sessions: number;
	readonly compression_sessions: number;
	readonly compression_percentile: number;
	readonly universe_percentile: number;
	readonly divergence_swing_sessions: number;
	readonly divergence_lookback: number;
	readonly divergence_valid_sessions: number;
	readonly exhaustion_rsi: number;
	readonly score: {
		readonly groups: Readonly<Record<ScoreGroup, number>>;
		readonly points: Readonly<Record<ScoreGroup, readonly [number, number, number?]>>;
		readonly ranks: Readonly<Record<V03Grade, number>>;
		readonly rsi: Readonly<Record<V03Direction, readonly [number, number]>>;
		readonly mfi: Readonly<Record<V03Direction, readonly [number, number]>>;
		readonly max_penalty: number;
		readonly atr_pct: number;
		readonly price_extension: number;
		readonly low_liquidity_factor: number;
		readonly penalties: readonly [number, number, number];
	};
}

export const V03_ANALYSIS_CONFIG = {
	version: 'v1-proposed',
	warmup_bars: 300,
	markets: {
		JP: { currency: 'JPY', sma_cross: [25, 75], min_median_turnover: 50_000_000 },
		US: { currency: 'USD', sma_cross: [50, 200], min_median_turnover: 500_000 }
	},
	turnover_sessions: 20,
	breakout_rvol: 1.5,
	accumulation_rvol: 1,
	accumulation_max_change_pct: 3,
	trend_adx: 25,
	pullback_sessions: 5,
	compression_sessions: 120,
	compression_percentile: 0.2,
	universe_percentile: 0.1,
	divergence_swing_sessions: 5,
	divergence_lookback: 90,
	divergence_valid_sessions: 5,
	exhaustion_rsi: 70,
	score: {
		groups: { trend: 25, momentum: 20, volume: 20, structure: 20, relative: 15 },
		points: {
			trend: [10, 8, 7],
			momentum: [8, 7, 5],
			volume: [10, 6, 4],
			structure: [12, 8],
			relative: [8, 7]
		},
		ranks: { S: 90, A: 80, B: 70, C: 60, D: 0 },
		rsi: { bull: [50, 70], bear: [30, 50] },
		mfi: { bull: [50, 80], bear: [20, 50] },
		max_penalty: 30,
		atr_pct: 8,
		price_extension: 0.15,
		low_liquidity_factor: 2,
		penalties: [10, 10, 5]
	}
} as const satisfies V03AnalysisConfig;

export interface V03Eligibility {
	status: 'eligible' | 'excluded';
	reason: string | null;
	median_turnover: number | null;
}

export interface V03Score {
	status: 'scored' | 'unscorable';
	score: number | null;
	grade: V03Grade | null;
	groups: Record<ScoreGroup, number> | null;
	penalty: number | null;
	missing: string[];
}

export function finiteV03(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export function readV03Feature(snapshot: FeatureSnapshot | null | undefined, feature: string) {
	const value = snapshot?.features[feature];
	return snapshot?.validity[feature] === true && finiteV03(value) ? value : null;
}

function completeValues<T extends string>(
	values: Record<T, number | null>
): {
	values: Record<T, number> | null;
	missing: string[];
} {
	const missing = Object.keys(values).filter((key) => values[key as T] === null);
	return missing.length === 0
		? { values: values as Record<T, number>, missing: [] }
		: { values: null, missing };
}

export function v03Grade(score: number, config: V03AnalysisConfig): V03Grade {
	const ranks: V03Grade[] = ['S', 'A', 'B', 'C', 'D'];
	return ranks.find((rank) => score >= config.score.ranks[rank]) ?? 'D';
}

export function scoreV03(
	market: Market,
	direction: V03Direction,
	snapshot: FeatureSnapshot | null,
	eligibility: V03Eligibility,
	close: number | null,
	previousClose: number | null,
	obvSlope: number | null,
	config: V03AnalysisConfig
): V03Score {
	const feature = (name: string) => readV03Feature(snapshot, name);
	const band = direction === 'bull' ? 'donchian_high_20' : 'donchian_low_20';
	const { values, missing } = completeValues({
		close,
		previous_close: previousClose,
		sma_25: feature('sma_25'),
		sma_75: feature('sma_75'),
		sma_200: feature('sma_200'),
		adx_14: feature('adx_14'),
		di_plus_14: feature('di_plus_14'),
		di_minus_14: feature('di_minus_14'),
		rsi_14: feature('rsi_14'),
		roc_20: feature('roc_20'),
		macd_hist: feature('macd_hist'),
		rvol_20: feature('rvol_20'),
		obv_slope_20: obvSlope,
		mfi_14: feature('mfi_14'),
		[band]: feature(band),
		roc_5: feature('roc_5'),
		relative_strength_20: feature('relative_strength_20'),
		relative_strength_60: feature('relative_strength_60'),
		atr_pct: feature('atr_pct'),
		median_turnover: eligibility.median_turnover
	});
	if (eligibility.reason) missing.unshift(eligibility.reason);
	if (values === null || eligibility.status === 'excluded') {
		return { status: 'unscorable', score: null, grade: null, groups: null, penalty: null, missing };
	}
	const d = direction === 'bull' ? 1 : -1;
	const { score } = config;
	const [rsiLow, rsiHigh] = score.rsi[direction];
	const [mfiLow, mfiHigh] = score.mfi[direction];
	const points = (group: ScoreGroup, ...conditions: boolean[]) =>
		Math.min(
			score.groups[group],
			conditions.reduce(
				(total, met, index) => total + (met ? (score.points[group][index] ?? 0) : 0),
				0
			)
		);
	const groups = {
		trend: points(
			'trend',
			d * (values.sma_25 - values.sma_75) > 0,
			d * (values.close - values.sma_200) > 0,
			values.adx_14 >= config.trend_adx && d * (values.di_plus_14 - values.di_minus_14) > 0
		),
		momentum: points(
			'momentum',
			d * values.roc_20 > 0,
			d * values.macd_hist > 0,
			values.rsi_14 >= rsiLow && values.rsi_14 <= rsiHigh
		),
		volume: points(
			'volume',
			values.rvol_20 >= config.breakout_rvol && d * (values.close - values.previous_close) > 0,
			d * values.obv_slope_20 > 0,
			values.mfi_14 >= mfiLow && values.mfi_14 <= mfiHigh
		),
		structure: points('structure', d * (values.close - values[band]) > 0, d * values.roc_5 > 0),
		relative: points(
			'relative',
			d * values.relative_strength_20 > 0,
			d * values.relative_strength_60 > 0
		)
	};
	const [atrPenalty, extensionPenalty, liquidityPenalty] = score.penalties;
	const priceExtension = Math.abs(values.close - values.sma_25);
	const penalty = Math.min(
		score.max_penalty,
		(values.atr_pct > score.atr_pct ? atrPenalty : 0) +
			(priceExtension > values.sma_25 * score.price_extension ? extensionPenalty : 0) +
			(values.median_turnover <
			config.markets[market].min_median_turnover * score.low_liquidity_factor
				? liquidityPenalty
				: 0)
	);
	const total = Object.values(groups).reduce((sum, group) => sum + group, 0);
	const bounded = Math.max(0, Math.min(100, total - penalty));
	return {
		status: 'scored',
		score: bounded,
		grade: v03Grade(bounded, config),
		groups,
		penalty,
		missing
	};
}
