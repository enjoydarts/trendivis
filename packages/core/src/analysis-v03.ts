import type {
	FeatureSnapshot,
	Market,
	NormalizedBar,
	SignalEvent
} from '../../contracts/src/index.ts';
import { finiteV03, readV03Feature, scoreV03, V03_ANALYSIS_CONFIG, v03Grade } from './v03-score.ts';
import type {
	V03AnalysisConfig,
	V03Direction,
	V03Eligibility,
	V03Grade,
	V03Score,
	V03Strategy
} from './v03-score.ts';

export { V03_ANALYSIS_CONFIG, V03_STRATEGIES } from './v03-score.ts';
export type {
	V03AnalysisConfig,
	V03Direction,
	V03Eligibility,
	V03Grade,
	V03Score,
	V03Strategy
} from './v03-score.ts';
export { matchesV03Screen, parseV03ScreenQuery, V03ScreenValidationError } from './v03-screen.ts';
export type { V03ScreenCondition, V03ScreenQuery, V03ScreenRow } from './v03-screen.ts';

export interface V03DivergenceEvidence {
	evidence_id: string;
	direction: V03Direction;
	prior_pivot_session: string;
	pivot_session: string;
	observed_session: string;
	observed_at: string;
}

export interface V03InstrumentInput {
	/** Retain the ID for instruments whose collection returned no rows. */
	instrument_id?: string;
	bars: readonly NormalizedBar[];
	snapshots: readonly FeatureSnapshot[];
	divergences?: readonly V03DivergenceEvidence[];
}

export interface V03MarketInput {
	market: Market;
	session: string;
	asOf: string;
	/** Market-local calendar dates. Supply these to preserve gaps missing from the entire universe. */
	sessions?: readonly string[];
	instruments: readonly V03InstrumentInput[];
	config?: V03AnalysisConfig;
}

export interface V03Ranks {
	relative_strength_percentile: number | null;
	momentum_percentile: number | null;
}

export interface V03RankPair {
	current: V03Ranks;
	previous: V03Ranks;
}

export interface V03Candidate {
	instrument_id: string;
	market: Market;
	session: string;
	direction: V03Direction | 'conflict';
	score: number | null;
	grade: V03Grade | null;
	event_ids: string[];
	strategy_ids: V03Strategy[];
	research_eligible: boolean;
}

export interface V03RankedCandidate extends V03Candidate {
	rank: number;
}

export interface V03InstrumentAnalysis {
	instrument_id: string;
	snapshot: FeatureSnapshot | null;
	eligibility: V03Eligibility;
	scores: Record<V03Direction, V03Score>;
	candidate: V03Candidate | null;
	ranks: V03Ranks;
}

export interface V03MarketAnalysis {
	market: Market;
	session: string;
	strategy_version: string;
	instruments: V03InstrumentAnalysis[];
	events: SignalEvent[];
	rankings: V03RankedCandidate[];
}

interface Day {
	bar: NormalizedBar | null;
	snapshot: FeatureSnapshot | null;
}
interface Instrument {
	id: string;
	days: Day[];
	divergences: readonly V03DivergenceEvidence[];
}
interface Trigger {
	strategy: V03Strategy;
	direction: V03Direction;
	evidence?: V03DivergenceEvidence;
}

export interface V03RankInput {
	relativeStrength: number | null;
	returns: readonly [number, number] | null;
}

export interface V03PreparedInstrument {
	id: string;
	snapshot: FeatureSnapshot | null;
	eligibility: V03Eligibility;
	scores: Record<V03Direction, V03Score>;
	qualityFlags: string[];
	currentRankInput: V03RankInput | null;
	previousRankInput: V03RankInput | null;
	triggers: Trigger[];
}

export interface V03MarketChunkContext {
	market: Market;
	session: string;
	asOf: string;
	sessions: readonly string[];
	config: V03AnalysisConfig;
}

export interface V03MarketChunk {
	context: V03MarketChunkContext;
	instruments: readonly V03PreparedInstrument[];
}

export interface V03RankedMarketChunk {
	context: V03MarketChunkContext;
	instruments: V03InstrumentAnalysis[];
	events: SignalEvent[];
	candidates: (V03Candidate & { score: number })[];
}

const DIRECTIONS: readonly V03Direction[] = ['bull', 'bear'];
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

function isSession(value: string) {
	const time = Date.parse(value);
	return (
		dayPattern.test(value) &&
		Number.isFinite(time) &&
		new Date(time).toISOString().startsWith(value)
	);
}

function compareId(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function utcInstant(value: string) {
	const match =
		/^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(
			value
		);
	if (!match) return Infinity;
	const [, time, fraction = ''] = match;
	const millis = Date.parse(`${time}Z`);
	return Number.isFinite(millis) ? millis + Number(fraction.padEnd(6, '0')) / 1000 : Infinity;
}

function marketSessions(input: V03MarketInput) {
	const dates =
		input.sessions ??
		[
			...new Set([
				input.session,
				...input.instruments.flatMap(({ bars, snapshots }) => [
					...bars.map(({ session }) => session),
					...snapshots.map(({ session }) => session)
				])
			])
		].sort(compareId);
	if (
		!dates.includes(input.session) ||
		dates.some((date, index) => !isSession(date) || (index > 0 && date <= dates[index - 1]))
	) {
		throw new RangeError('Scan requires an ascending market calendar containing its session');
	}
	return dates;
}

function indexInstrument(
	input: V03InstrumentInput,
	market: Market,
	sessions: readonly string[],
	dateSet: ReadonlySet<string>,
	cutoff: number
): Instrument {
	const id =
		input.instrument_id ?? input.bars[0]?.instrument_id ?? input.snapshots[0]?.instrument_id;
	if (!id) throw new RangeError('Scan instrument requires an ID');
	const bars = new Map<string, NormalizedBar>();
	const snapshots = new Map<string, FeatureSnapshot>();
	for (const bar of input.bars) {
		if (!dateSet.has(bar.session) || utcInstant(bar.available_at) > cutoff) continue;
		if (bar.instrument_id !== id || bar.market !== market || bars.has(bar.session)) {
			throw new RangeError(
				'Scan bars require a common instrument and market and one revision per session'
			);
		}
		bars.set(bar.session, bar);
	}
	for (const snapshot of input.snapshots) {
		if (!dateSet.has(snapshot.session) || utcInstant(snapshot.available_at) > cutoff) continue;
		if (
			snapshot.instrument_id !== id ||
			snapshot.market !== market ||
			snapshots.has(snapshot.session)
		) {
			throw new RangeError(
				'Scan snapshots require a common instrument and market and one revision per session'
			);
		}
		snapshots.set(snapshot.session, snapshot);
	}
	return {
		id,
		divergences: input.divergences ?? [],
		days: sessions.map((date) => {
			const bar = bars.get(date) ?? null;
			const snapshot = snapshots.get(date) ?? null;
			return { bar, snapshot: snapshot?.price_basis === bar?.adjustment_policy ? snapshot : null };
		})
	};
}

function validPrices(bar: NormalizedBar | null | undefined): bar is NormalizedBar & {
	open: number;
	high: number;
	low: number;
	close: number;
} {
	return (
		!!bar &&
		bar.adjustment_policy !== 'total_return_adjusted' &&
		!bar.quality_flags.includes('unverified_price_adjustment') &&
		finiteV03(bar.open) &&
		finiteV03(bar.high) &&
		finiteV03(bar.low) &&
		finiteV03(bar.close) &&
		bar.low > 0 &&
		bar.low <= Math.min(bar.open, bar.close) &&
		bar.high >= Math.max(bar.open, bar.close)
	);
}

function price(day: Day | undefined, field: 'open' | 'close' | 'high' | 'low' = 'close') {
	return validPrices(day?.bar) ? day.bar[field] : null;
}

function feature(day: Day | undefined, key: string) {
	return validPrices(day?.bar) ? readV03Feature(day.snapshot, key) : null;
}

function turnover(bar: NormalizedBar | null, currency: string) {
	if (!bar || bar.currency !== currency) return null;
	const raw = bar.adjustment_policy === 'raw';
	const close = bar.close_raw ?? (raw ? bar.close : null);
	const volume =
		bar.volume_raw ??
		(raw && !bar.quality_flags.includes('split_adjusted_volume') ? bar.volume : null);
	if (!finiteV03(close) || close <= 0 || !finiteV03(volume) || volume < 0) return null;
	const value = close * volume;
	return Number.isFinite(value) ? value : null;
}

function windowValues(
	days: readonly Day[],
	end: number,
	count: number,
	read: (day: Day) => number | null
) {
	const start = end - count + 1;
	if (start < 0 || end >= days.length) return null;
	const values: number[] = [];
	for (let index = start; index <= end; index++) {
		const value = read(days[index]);
		if (value === null) return null;
		values.push(value);
	}
	return values;
}

function eligible(
	days: readonly Day[],
	end: number,
	market: Market,
	config: V03AnalysisConfig
): V03Eligibility {
	const excluded = (reason: string, median_turnover: number | null = null): V03Eligibility => ({
		status: 'excluded',
		reason,
		median_turnover
	});
	const day = days[end];
	if (!day?.bar) return excluded('bar_unavailable');
	const { bar } = day;
	if (bar.adjustment_policy === 'total_return_adjusted') return excluded('unsupported_price_basis');
	if (bar.quality_flags.includes('unverified_price_adjustment'))
		return excluded('unverified_price_adjustment');
	if (!validPrices(bar)) return excluded('invalid_ohlc');
	if (!day.snapshot) return excluded('snapshot_unavailable');
	if (day.snapshot.quality_flags.includes('unverified_price_adjustment')) {
		return excluded('unverified_price_adjustment');
	}
	if (!finiteV03(bar.volume) || bar.volume < 0) return excluded('volume_unavailable');
	const marketConfig = config.markets[market];
	if (bar.currency !== marketConfig.currency) return excluded('unsupported_currency');
	if (
		!windowValues(days, end, config.warmup_bars, (entry) =>
			validPrices(entry.bar) && entry.bar.adjustment_policy === bar.adjustment_policy ? 1 : null
		)
	) {
		return excluded('insufficient_history');
	}
	const amounts = windowValues(days, end, config.turnover_sessions, ({ bar }) =>
		turnover(bar, marketConfig.currency)
	);
	if (!amounts) return excluded('raw_turnover_unavailable');
	amounts.sort((a, b) => a - b);
	const lower = amounts[Math.floor((amounts.length - 1) / 2)];
	const upper = amounts[Math.floor(amounts.length / 2)];
	const median = lower + (upper - lower) / 2;
	return median < marketConfig.min_median_turnover
		? excluded('below_minimum_turnover', median)
		: { status: 'eligible', reason: null, median_turnover: median };
}

function obvSlope(days: readonly Day[], end: number) {
	// The slope sign is the sign of the centered least-squares numerator over 20 observations.
	const values = windowValues(days, end, 20, (day) => feature(day, 'obv'));
	if (!values) return null;
	const slope = values.reduce((sum, value, index) => sum + (index - 9.5) * (value - values[0]), 0);
	return Number.isFinite(slope) ? slope / 665 : null;
}

function above(a: number | null, b: number | null, direction: V03Direction): boolean | null {
	if (a === null || b === null) return null;
	return direction === 'bull' ? a > b : a < b;
}

function crossed(current: boolean | null, previous: boolean | null) {
	return current === true && previous === false;
}

function trend(day: Day | undefined, direction: V03Direction, config: V03AnalysisConfig) {
	const fast = feature(day, 'sma_25');
	const slow = feature(day, 'sma_75');
	const closeOrder = above(price(day), fast, direction);
	const maOrder = above(fast, slow, direction);
	const diOrder = above(feature(day, 'di_plus_14'), feature(day, 'di_minus_14'), direction);
	const adx = feature(day, 'adx_14');
	if (closeOrder === null || maOrder === null || diOrder === null || adx === null) return null;
	return closeOrder && maOrder && diOrder && adx >= config.trend_adx;
}

function accumulation(day: Day | undefined, slope: number | null, config: V03AnalysisConfig) {
	const change = feature(day, 'return_20_pct');
	const rvol = feature(day, 'rvol_20');
	if (change === null || rvol === null || slope === null) return null;
	return (
		slope > 0 &&
		Math.abs(change) <= config.accumulation_max_change_pct &&
		rvol >= config.accumulation_rvol
	);
}

function recentTouch(days: readonly Day[], end: number, count: number) {
	return days
		.slice(Math.max(0, end - count + 1), end + 1)
		.some((day) => above(price(day, 'low'), feature(day, 'sma_25'), 'bull') === false);
}

function compression(days: readonly Day[], end: number, config: V03AnalysisConfig) {
	const widths = windowValues(days, end, config.compression_sessions, (day) =>
		feature(day, 'bb_width')
	);
	if (!widths) return false;
	const last = widths.at(-1)!;
	widths.sort((a, b) => a - b);
	return last <= widths[Math.ceil(widths.length * config.compression_percentile) - 1];
}

function rankIndependentTriggers(
	instrument: Instrument,
	sessions: readonly string[],
	asOf: string,
	market: Market,
	config: V03AnalysisConfig,
	slope: number | null
): Trigger[] {
	const { days } = instrument;
	const end = days.length - 1;
	const current = days[end];
	const prior = days[end - 1];
	const close = price(current);
	const previousClose = price(prior);
	const results: Trigger[] = [];
	const add = (strategy: V03Strategy, direction: V03Direction, matched: boolean) => {
		if (matched) results.push({ strategy, direction });
	};
	const cross = config.markets[market].sma_cross.map((period) => `sma_${period}`);
	const rvol = feature(current, 'rvol_20');
	const liquidBreak = rvol !== null && rvol >= config.breakout_rvol;
	const compressed = compression(days, end - 1, config);

	for (const direction of DIRECTIONS) {
		const bull = direction === 'bull';
		const band = bull ? 'donchian_high_20' : 'donchian_low_20';
		add(
			bull ? 'breakout_20' : 'breakdown_20',
			direction,
			liquidBreak &&
				crossed(
					above(close, feature(current, band), direction),
					above(previousClose, feature(prior, band), direction)
				)
		);
		add(
			'trend_follow',
			direction,
			crossed(trend(current, direction, config), trend(prior, direction, config))
		);
		add(
			'golden_dead_cross',
			direction,
			crossed(
				above(feature(current, cross[0]), feature(current, cross[1]), direction),
				above(feature(prior, cross[0]), feature(prior, cross[1]), direction)
			)
		);
		const priorBand = feature(prior, bull ? 'bb_upper' : 'bb_lower');
		add(
			'squeeze',
			direction,
			compressed &&
				crossed(above(close, priorBand, direction), above(previousClose, priorBand, direction))
		);
		const evidence = confirmedReversal(instrument, sessions, asOf, direction, config);
		if (evidence) results.push({ strategy: 'reversal', direction, evidence });
	}
	const fast = feature(current, 'sma_25');
	const recovered = crossed(
		above(close, fast, 'bull'),
		above(previousClose, feature(prior, 'sma_25'), 'bull')
	);
	add(
		'pullback',
		'bull',
		recovered &&
			above(fast, feature(current, 'sma_75'), 'bull') === true &&
			above(close, price(current, 'open'), 'bull') === true &&
			recentTouch(days, end, config.pullback_sessions)
	);
	add(
		'accumulation',
		'bull',
		crossed(
			accumulation(current, slope, config),
			accumulation(prior, obvSlope(days, end - 1), config)
		)
	);
	const hist = windowValues(days, end, 4, (day) => feature(day, 'macd_hist'));
	const rsi = feature(current, 'rsi_14');
	const priorRsi = feature(prior, 'rsi_14');
	add(
		'exhaustion',
		'bear',
		above(close, feature(current, 'sma_75'), 'bull') === true &&
			rsi !== null &&
			priorRsi !== null &&
			rsi <= config.exhaustion_rsi &&
			priorRsi > config.exhaustion_rsi &&
			!!hist &&
			hist.slice(1).every((value, index) => value < hist[index])
	);
	return results;
}

function regularPivot(
	days: readonly Day[],
	index: number,
	side: 'low' | 'high',
	halfWidth: number
) {
	const direction = side === 'low' ? 'bear' : 'bull';
	const point = price(days[index], side);
	const rsi = feature(days[index], 'rsi_14');
	if (point === null || rsi === null) return null;
	for (let other = index - halfWidth; other <= index + halfWidth; other++) {
		if (other === index) continue;
		if (above(point, price(days[other], side), direction) !== true) return null;
	}
	return { point, rsi };
}

function confirmedReversal(
	instrument: Instrument,
	sessions: readonly string[],
	asOf: string,
	direction: V03Direction,
	config: V03AnalysisConfig
): V03DivergenceEvidence | undefined {
	const { days } = instrument;
	const end = days.length - 1;
	const side = direction === 'bull' ? 'low' : 'high';
	const reversalAt = (index: number) =>
		above(
			price(days[index]),
			price(days[index - 1], direction === 'bull' ? 'high' : 'low'),
			direction
		) === true;
	if (!reversalAt(end)) return undefined;

	const half = config.divergence_swing_sessions;
	const earliestObserved = Math.max(0, end - config.divergence_valid_sessions);
	const cutoff = utcInstant(asOf);
	for (let confirmed = end; confirmed >= 2 * half; confirmed--) {
		const availableAt = days[confirmed].snapshot?.available_at;
		if (!availableAt) continue;
		const observedFloor = availableAt.slice(0, 10);
		if (confirmed < earliestObserved && observedFloor <= sessions[earliestObserved - 1]) continue;
		const localObserved = sessions.findIndex(
			(session, index) => index >= confirmed && session >= observedFloor
		);
		if (localObserved < earliestObserved) continue;
		const pivot = confirmed - half;
		const current = regularPivot(days, pivot, side, half);
		if (!current) continue;
		for (
			let preceding = pivot - half;
			preceding >= Math.max(half, pivot - config.divergence_lookback);
			preceding--
		) {
			const previous = regularPivot(days, preceding, side, half);
			if (!previous) continue;
			const divergent =
				above(current.point, previous.point, direction === 'bull' ? 'bear' : 'bull') &&
				above(current.rsi, previous.rsi, direction);
			if (!divergent) break;

			const supplied = instrument.divergences.find(
				(evidence) =>
					evidence.direction === direction &&
					evidence.pivot_session === sessions[pivot] &&
					evidence.prior_pivot_session === sessions[preceding] &&
					evidence.observed_session === sessions[localObserved] &&
					utcInstant(evidence.observed_at) >= utcInstant(availableAt) &&
					utcInstant(evidence.observed_at) <= cutoff &&
					evidence.observed_at.slice(0, 10) <= evidence.observed_session
			);
			let previouslyTriggered = false;
			for (let day = localObserved; day < end; day++) {
				if (reversalAt(day)) {
					previouslyTriggered = true;
					break;
				}
			}
			if (previouslyTriggered) break;
			return (
				supplied ?? {
					evidence_id: [
						'rsi-divergence',
						instrument.id,
						direction,
						sessions[preceding],
						sessions[pivot]
					]
						.map(encodeURIComponent)
						.join(':'),
					direction,
					prior_pivot_session: sessions[preceding],
					pivot_session: sessions[pivot],
					observed_session: sessions[localObserved],
					observed_at: availableAt
				}
			);
		}
	}
	return undefined;
}

function percentiles(values: readonly { id: string; value: number }[]) {
	const order = [...values].sort((a, b) => a.value - b.value || compareId(a.id, b.id));
	const ranks = new Map<string, number>();
	if (order.length < 2) return ranks;

	// Equal values share the midpoint of their occupied ranks, so ties never favor instrument IDs.
	let first = 0;
	while (first < order.length) {
		let last = first;
		while (last + 1 < order.length && order[last + 1].value === order[first].value) last++;
		const percentile = (first + last) / (2 * (order.length - 1));
		for (let index = first; index <= last; index++) ranks.set(order[index].id, percentile);
		first = last + 1;
	}
	return ranks;
}

function rankInput(day: Day | undefined, eligibility: V03Eligibility): V03RankInput | null {
	if (eligibility.status !== 'eligible') return null;
	const rel20 = feature(day, 'relative_strength_20');
	const rel60 = feature(day, 'relative_strength_60');
	const ret20 = feature(day, 'return_20_pct');
	const ret60 = feature(day, 'return_60_pct');
	return {
		relativeStrength: rel20 !== null && rel60 !== null ? rel20 / 2 + rel60 / 2 : null,
		returns: ret20 !== null && ret60 !== null ? [ret20, ret60] : null
	};
}

function marketPercentiles(
	instruments: readonly V03PreparedInstrument[],
	key: 'currentRankInput' | 'previousRankInput'
) {
	const relative: { id: string; value: number }[] = [];
	const returns20: { id: string; value: number }[] = [];
	const returns60: { id: string; value: number }[] = [];
	for (const { id, [key]: input } of instruments) {
		if (!input) continue;
		if (input.relativeStrength !== null) relative.push({ id, value: input.relativeStrength });
		if (input.returns) {
			returns20.push({ id, value: input.returns[0] });
			returns60.push({ id, value: input.returns[1] });
		}
	}
	const relativeRanks = percentiles(relative);
	const ranks20 = percentiles(returns20);
	const ranks60 = percentiles(returns60);
	const momentumRanks = percentiles(
		[...ranks20].map(([id, rank]) => ({ id, value: (rank + ranks60.get(id)!) / 2 }))
	);
	return (id: string): V03Ranks => ({
		relative_strength_percentile: relativeRanks.get(id) ?? null,
		momentum_percentile: momentumRanks.get(id) ?? null
	});
}

function rankTailTriggers(current: V03Ranks, previous: V03Ranks, percentile: number): Trigger[] {
	const results: Trigger[] = [];
	for (const direction of DIRECTIONS) {
		const inTail = (value: number | null) =>
			value === null ? null : direction === 'bull' ? value >= 1 - percentile : value <= percentile;
		if (
			crossed(
				inTail(current.relative_strength_percentile),
				inTail(previous.relative_strength_percentile)
			)
		) {
			results.push({ strategy: 'relative_strength', direction });
		}
		if (crossed(inTail(current.momentum_percentile), inTail(previous.momentum_percentile))) {
			results.push({ strategy: 'momentum', direction });
		}
	}
	return results;
}

function orderUniqueInstruments<T>(instruments: T[], id: (instrument: T) => string): T[] {
	instruments.sort((a, b) => compareId(id(a), id(b)));
	if (
		instruments.some(
			(instrument, index) => index > 0 && id(instruments[index - 1]) === id(instrument)
		)
	) {
		throw new RangeError('Scan requires unique instrument IDs within a market');
	}
	return instruments;
}

/** Evaluate each instrument without using any cross-sectional ranks. */
export function prepareV03MarketChunk(input: V03MarketInput): V03MarketChunk {
	const { market, session, asOf } = input;
	const config = structuredClone(input.config ?? V03_ANALYSIS_CONFIG);
	const cutoff = utcInstant(asOf);
	if (!Number.isFinite(cutoff)) throw new RangeError('Scan asOf requires a UTC timestamp');
	const calendar = [...marketSessions(input)];
	const sessions = calendar.filter((date) => date <= session);
	const end = sessions.length - 1;
	const dateSet = new Set(sessions);

	const instruments = input.instruments.map((source): V03PreparedInstrument => {
		const instrument = indexInstrument(source, market, sessions, dateSet, cutoff);
		const { id, days } = instrument;
		const gate = eligible(days, end, market, config);
		const snapshot = days[end].snapshot;
		const slope = obvSlope(days, end);
		const close = price(days[end]);
		const previousClose = price(days[end - 1]);
		const scores = {
			bull: scoreV03(market, 'bull', snapshot, gate, close, previousClose, slope, config),
			bear: scoreV03(market, 'bear', snapshot, gate, close, previousClose, slope, config)
		};

		return {
			id,
			snapshot,
			eligibility: gate,
			scores,
			qualityFlags: [
				...new Set([...(days[end].bar?.quality_flags ?? []), ...(snapshot?.quality_flags ?? [])])
			].sort(compareId),
			currentRankInput: rankInput(days[end], gate),
			previousRankInput: rankInput(days[end - 1], eligible(days, end - 1, market, config)),
			triggers:
				snapshot && gate.status === 'eligible'
					? rankIndependentTriggers(instrument, sessions, asOf, market, config, slope)
					: []
		};
	});
	return {
		context: { market, session, asOf, sessions: calendar, config },
		instruments: orderUniqueInstruments(instruments, ({ id }) => id)
	};
}

function canonicalIdentity(value: unknown) {
	return JSON.stringify(value, (_key, entry: unknown) => {
		if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
		return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => compareId(a, b)));
	});
}

function contextIdentity({ market, session, asOf, sessions, config }: V03MarketChunkContext) {
	return canonicalIdentity([market, session, asOf, sessions, config]);
}

function assertMarketChunkContext(context: V03MarketChunkContext) {
	if (
		!context ||
		(context.market !== 'JP' && context.market !== 'US') ||
		!isSession(context.session) ||
		!Number.isFinite(utcInstant(context.asOf)) ||
		!Array.isArray(context.sessions) ||
		!context.sessions.includes(context.session) ||
		typeof context.config?.version !== 'string' ||
		!Number.isFinite(context.config.universe_percentile)
	) {
		throw new RangeError('Scan requires a valid market chunk context');
	}
}

function validPercentile(value: number | null, inputPresent: boolean) {
	return value === null || (inputPresent && finiteV03(value) && value >= 0 && value <= 1);
}

function validRanks(rank: V03Ranks, input: V03RankInput | null) {
	return (
		rank &&
		validPercentile(rank.relative_strength_percentile, input?.relativeStrength != null) &&
		validPercentile(rank.momentum_percentile, input?.returns != null)
	);
}

/** Apply ranks computed across the full market universe, including explicit null ranks. */
export function finalizeV03RankedChunk(
	chunk: V03MarketChunk,
	marketRanks: ReadonlyMap<string, V03RankPair>
): V03RankedMarketChunk {
	const { context } = chunk;
	assertMarketChunkContext(context);
	const { market, session, asOf, config } = context;
	const events: SignalEvent[] = [];
	const candidates: V03RankedMarketChunk['candidates'] = [];
	const ordered = orderUniqueInstruments([...chunk.instruments], ({ id }) => id);
	const instruments = ordered.map((instrument): V03InstrumentAnalysis => {
		const { id, snapshot, eligibility: gate, qualityFlags, scores } = instrument;
		const pair = marketRanks.get(id);
		if (
			!pair ||
			!validRanks(pair.current, instrument.currentRankInput) ||
			!validRanks(pair.previous, instrument.previousRankInput)
		) {
			throw new RangeError(`Scan has missing or invalid ranks for instrument ${id}`);
		}
		const ranks: V03Ranks = {
			relative_strength_percentile: pair.current.relative_strength_percentile,
			momentum_percentile: pair.current.momentum_percentile
		};
		let candidate: V03Candidate | null = null;
		if (snapshot && gate.status === 'eligible') {
			const triggers = [
				...instrument.triggers,
				...rankTailTriggers(ranks, pair.previous, config.universe_percentile)
			].sort((a, b) => compareId(a.strategy, b.strategy));
			const matched = triggers.map(({ strategy, direction, evidence }): SignalEvent => ({
				event_id: [
					market,
					id,
					strategy,
					config.version,
					evidence?.pivot_session ?? session,
					direction
				]
					.map(encodeURIComponent)
					.join(':'),
				instrument_id: id,
				strategy_id: strategy,
				strategy_version: config.version,
				engine_version: snapshot.feature_version,
				data_revision: snapshot.input_revision,
				event_date: evidence?.pivot_session ?? session,
				observed_date: session,
				observed_at: asOf,
				direction,
				score: scores[direction].score,
				quality_flags: [...qualityFlags],
				evidence_ids: evidence ? [evidence.evidence_id] : []
			}));
			events.push(...matched);
			if (matched.length > 0) {
				const directions = new Set(matched.map(({ direction }) => direction));
				const direction = directions.size > 1 ? 'conflict' : matched[0].direction;
				const availableScores = matched.map(({ score }) => score).filter(finiteV03);
				const score = availableScores.length ? Math.max(...availableScores) : null;
				candidate = {
					instrument_id: id,
					market,
					session,
					direction,
					score,
					grade: score === null ? null : v03Grade(score, config),
					event_ids: matched.map(({ event_id }) => event_id),
					strategy_ids: [...new Set(triggers.map(({ strategy }) => strategy))],
					research_eligible: direction !== 'conflict' && score !== null
				};
				if (score !== null) candidates.push({ ...candidate, score });
			}
		}
		return { instrument_id: id, snapshot, eligibility: gate, scores, candidate, ranks };
	});
	return { context, instruments, events, candidates };
}

/** Assemble ranked chunks without changing their cross-sectional market ranks. */
export function mergeV03RankedChunks(
	context: V03MarketChunkContext,
	chunks: readonly V03RankedMarketChunk[]
): V03MarketAnalysis {
	assertMarketChunkContext(context);
	if (!chunks.length) throw new RangeError('Scan requires at least one market chunk');
	const identity = contextIdentity(context);
	for (const chunk of chunks) {
		if (chunk.context === context) continue;
		assertMarketChunkContext(chunk.context);
		if (contextIdentity(chunk.context) !== identity) {
			throw new RangeError('Scan requires matching market chunk context');
		}
	}
	const instruments = orderUniqueInstruments(
		chunks.flatMap((chunk) => chunk.instruments),
		({ instrument_id }) => instrument_id
	);
	// Stable sorting preserves each instrument's trigger order within its ranked chunk.
	const events = chunks
		.flatMap((chunk) => chunk.events)
		.sort((a, b) => compareId(a.instrument_id, b.instrument_id));
	const rankings = chunks
		.flatMap((chunk) => chunk.candidates)
		.sort((a, b) => b.score - a.score || compareId(a.instrument_id, b.instrument_id))
		.map((candidate, index) => ({ ...candidate, rank: index + 1 }));
	const { market, session, config } = context;
	return { market, session, strategy_version: config.version, instruments, events, rankings };
}

/** Finalize every instrument against the same current and prior market universe. */
export function finalizeV03Market(chunks: readonly V03MarketChunk[]): V03MarketAnalysis {
	const first = chunks[0];
	if (!first) throw new RangeError('Scan requires at least one market chunk');
	const universe = chunks.flatMap(({ instruments }) => instruments);
	const current = marketPercentiles(universe, 'currentRankInput');
	const previous = marketPercentiles(universe, 'previousRankInput');
	const ranks = new Map(
		universe.map(({ id }) => [id, { current: current(id), previous: previous(id) }])
	);
	return mergeV03RankedChunks(
		first.context,
		chunks.map((chunk) => finalizeV03RankedChunk(chunk, ranks))
	);
}

/** Compare historical ranks using each session's own frozen roster and features. */
export function finalizeV03HistoricalMarket(
	current: V03MarketChunk,
	previous?: V03MarketChunk
): V03MarketAnalysis {
	const { context } = current;
	assertMarketChunkContext(context);
	marketSessions({ ...context, instruments: [] });
	if (previous) {
		const prior = previous.context;
		assertMarketChunkContext(prior);
		marketSessions({ ...prior, instruments: [] });
		const currentPriorIndex = context.sessions.indexOf(context.session) - 1;
		const priorIndex = prior.sessions.indexOf(prior.session);
		const sharedSessions = Math.min(currentPriorIndex, priorIndex) + 1;
		const currentStart = currentPriorIndex + 1 - sharedSessions;
		const priorStart = priorIndex + 1 - sharedSessions;
		if (
			context.market !== prior.market ||
			context.sessions[currentPriorIndex] !== prior.session ||
			utcInstant(prior.asOf) >= utcInstant(context.asOf) ||
			canonicalIdentity(context.config) !== canonicalIdentity(prior.config) ||
			!context.sessions
				.slice(currentStart, currentPriorIndex + 1)
				.every((date, offset) => date === prior.sessions[priorStart + offset])
		) {
			throw new RangeError(
				'Scan requires matching historical context and an earlier adjacent session'
			);
		}
	}

	const priorRoster = orderUniqueInstruments([...(previous?.instruments ?? [])], ({ id }) => id);
	const priorInputs = new Map(
		priorRoster.map(({ id, currentRankInput }) => [id, currentRankInput])
	);
	const currentRanks = marketPercentiles(current.instruments, 'currentRankInput');
	const previousRanks = marketPercentiles(priorRoster, 'currentRankInput');
	const instruments = current.instruments.map((instrument) => ({
		...instrument,
		previousRankInput: priorInputs.get(instrument.id) ?? null
	}));
	const ranks = new Map(
		instruments.map(({ id }) => [id, { current: currentRanks(id), previous: previousRanks(id) }])
	);
	return mergeV03RankedChunks(context, [finalizeV03RankedChunk({ context, instruments }, ranks)]);
}

export function analyzeV03Market(input: V03MarketInput): V03MarketAnalysis {
	return finalizeV03Market([prepareV03MarketChunk(input)]);
}
