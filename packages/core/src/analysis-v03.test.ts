import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureSnapshot, NormalizedBar } from '../../contracts/src/index.ts';
import * as rankedAnalysis from './index.ts';
import {
	analyzeV03Market,
	finalizeV03Market,
	matchesV03Screen,
	parseV03ScreenQuery,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG
} from './analysis-v03.ts';

const config = { ...V03_ANALYSIS_CONFIG, warmup_bars: 20 };
const dates = Array.from({ length: 130 }, (_, index) =>
	new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10)
);
const index = 129;
const features = {
	sma_25: 101,
	sma_50: 99,
	sma_75: 100,
	sma_200: 90,
	adx_14: 25,
	di_plus_14: 30,
	di_minus_14: 20,
	rvol_20: 1.5,
	roc_5: 3,
	roc_20: 3,
	return_20_pct: 3,
	return_60_pct: 5,
	obv: 0,
	mfi_14: 70,
	rsi_14: 65,
	atr_pct: 4,
	macd_hist: 2,
	donchian_high_20: 109,
	donchian_low_20: 95,
	relative_strength_20: 2,
	relative_strength_60: 4,
	bb_width: 0.15,
	bb_upper: 150,
	bb_lower: 50
};

function fixture(instrument_id = '7203', market: NormalizedBar['market'] = 'JP') {
	const bars: NormalizedBar[] = dates.map((session, day) => ({
		instrument_id,
		market,
		session,
		provider: 'synthetic',
		revision: 'revision',
		available_at: `${session}T22:00:00Z`,
		adjustment_policy: 'split_adjusted',
		currency: market === 'JP' ? 'JPY' : 'USD',
		open: 100,
		high: 112,
		low: 100,
		close: day === index ? 110 : 100,
		volume: 2000,
		close_raw: 1000,
		volume_raw: 100_000,
		quality_flags: ['verified_price_adjustment']
	}));
	const snapshots: FeatureSnapshot[] = dates.map((session, day) => ({
		instrument_id,
		market,
		session,
		available_at: bars[day].available_at,
		feature_version: 'fixture-v1',
		input_revision: `revision-${day}`,
		price_basis: 'split_adjusted',
		features: { ...features, obv: day * 100 },
		validity: Object.fromEntries(Object.keys(features).map((key) => [key, true])),
		unavailable_reasons: {},
		quality_flags: []
	}));
	return { bars, snapshots };
}

function scan(day: number, instruments: ReturnType<typeof fixture>[]) {
	return analyzeV03Market({
		market: instruments[0].bars[0].market,
		session: dates[day],
		asOf: `${dates[day]}T23:00:00Z`,
		sessions: dates,
		instruments,
		config
	});
}

test('uses raw turnover and awards bounded full score only for a fresh confirmed breakout', () => {
	const symbol = fixture();
	const result = scan(index, [symbol]);
	const current = result.instruments[0];

	assert.equal(current.eligibility.median_turnover, 100_000_000);
	assert.deepEqual(current.scores.bull.groups, {
		trend: 25,
		momentum: 20,
		volume: 20,
		structure: 20,
		relative: 15
	});
	assert.equal(current.scores.bull.score, 100);
	assert.equal(current.scores.bull.grade, 'S');
	assert.equal(result.events.filter(({ strategy_id }) => strategy_id === 'breakout_20').length, 1);

	symbol.bars[index - 1].close = 110;
	assert.equal(
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'breakout_20'),
		false
	);
});

test('only compares visible snapshots and leaves a missing required feature unscorable', () => {
	const symbol = fixture();
	symbol.snapshots[index].validity.relative_strength_60 = false;
	const result = scan(index, [symbol]);
	assert.equal(result.instruments[0].scores.bull.status, 'unscorable');
	assert.equal(result.instruments[0].scores.bull.score, null);
	assert.deepEqual(result.instruments[0].scores.bull.missing, ['relative_strength_60']);
	assert.equal(
		result.events.some(({ strategy_id }) => strategy_id === 'breakout_20'),
		true
	);
	assert.deepEqual(result.rankings, []);

	symbol.snapshots[index].available_at = `${dates[index]}T23:30:00Z`;
	assert.equal(scan(index, [symbol]).instruments[0].eligibility.reason, 'snapshot_unavailable');
});

test('retains both directions and sorts eligible candidates stably by instrument ID', () => {
	const a = fixture('0123');
	const b = fixture('123A');
	for (const symbol of [a, b]) {
		symbol.snapshots[index - 1].features.sma_25 = 95;
		symbol.snapshots[index].features.rsi_14 = 65;
		symbol.snapshots[index - 1].features.rsi_14 = 71;
		for (let offset = 1; offset <= 3; offset++) {
			symbol.snapshots[index - offset].features.macd_hist = 2 + offset;
		}
	}
	const result = scan(index, [b, a]);
	assert.deepEqual(
		result.rankings.map(({ instrument_id, rank }) => [instrument_id, rank]),
		[
			['0123', 1],
			['123A', 2]
		]
	);
	const candidate = result.instruments.find(
		({ instrument_id }) => instrument_id === '0123'
	)?.candidate;
	assert.equal(candidate?.direction, 'conflict');
	assert.equal(candidate?.research_eligible, false);
	assert.deepEqual(candidate?.strategy_ids, [
		'breakout_20',
		'exhaustion',
		'golden_dead_cross',
		'trend_follow'
	]);
	assert.equal(candidate?.event_ids.length, 4);
});

test('rank and event history is prefix-invariant with future revisions excluded', () => {
	const symbol = fixture();
	const past = scan(index - 1, [symbol]);
	const prefix = { bars: symbol.bars.slice(0, -1), snapshots: symbol.snapshots.slice(0, -1) };
	assert.deepEqual(past, scan(index - 1, [prefix]));
	const us = fixture('ABC', 'US');
	us.snapshots[index - 1].features.sma_50 = 90;
	us.snapshots[index].features.sma_50 = 89;
	assert.equal(
		scan(index, [us]).events.find(({ strategy_id }) => strategy_id === 'golden_dead_cross')
			?.direction,
		'bear'
	);
});

test('screener validates typed fields and queries the published universe percentile', () => {
	const relative = { field: 'relative_strength_percentile', op: 'gte', value: 0.9 };
	const query = parseV03ScreenQuery({
		version: 'v1',
		where: { op: 'and', conditions: [relative, { field: 'rsi_14', op: 'lt', value: 70 }] }
	});
	const snapshot = fixture().snapshots[index];
	assert.equal(
		matchesV03Screen(query, {
			snapshot,
			ranks: { relative_strength_percentile: 0.95, momentum_percentile: null }
		}),
		true
	);
	snapshot.validity.rsi_14 = false;
	assert.equal(
		matchesV03Screen(query, {
			snapshot,
			ranks: { relative_strength_percentile: 0.95, momentum_percentile: null }
		}),
		false
	);
	assert.throws(
		() => parseV03ScreenQuery({ version: 'v1', where: { ...relative, value: '0.9' } }),
		/value/i
	);
	assert.throws(
		() => parseV03ScreenQuery({ version: 'v1', where: { ...relative, field: '__proto__' } }),
		/field/i
	);
	assert.throws(
		() =>
			parseV03ScreenQuery({
				version: 'v1',
				where: { op: 'or', conditions: Array(21).fill(relative) }
			}),
		/20/
	);
	assert.throws(
		() =>
			parseV03ScreenQuery({
				version: 'v1',
				where: {
					op: 'and',
					conditions: [{ op: 'and', conditions: [{ op: 'and', conditions: [relative] }] }]
				}
			}),
		/3/
	);
});

test('requires fresh bearish structure and matches RVOL at its exact threshold', () => {
	const symbol = fixture();
	const latest = symbol.bars[index];
	latest.low = 89;
	latest.close = 90;
	symbol.snapshots[index].features.rvol_20 = 1.499;
	assert.equal(
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'breakdown_20'),
		false
	);
	symbol.snapshots[index].features.rvol_20 = 1.5;
	assert.equal(
		scan(index, [symbol]).events.find(({ strategy_id }) => strategy_id === 'breakdown_20')
			?.direction,
		'bear'
	);
	latest.close = 95;
	assert.equal(
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'breakdown_20'),
		false
	);
	symbol.snapshots[index - 1].validity.donchian_low_20 = false;
	latest.close = 90;
	assert.equal(
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'breakdown_20'),
		false
	);
});

test('applies group and penalty caps without rescaling the surviving groups', () => {
	const symbol = fixture();
	symbol.bars[index].close = 120;
	symbol.bars[index].high = 120;
	for (const bar of symbol.bars) bar.volume_raw = 50_000;
	symbol.snapshots[index].features.atr_pct = 9;
	const result = analyzeV03Market({
		market: 'JP',
		session: dates[index],
		asOf: `${dates[index]}T23:00:00Z`,
		instruments: [symbol],
		config: {
			...config,
			version: 'synthetic-score-cap',
			score: { ...config.score, groups: { ...config.score.groups, volume: 16 }, max_penalty: 21 }
		}
	});
	assert.equal(result.strategy_version, 'synthetic-score-cap');
	assert.equal(result.instruments[0].scores.bull.groups?.volume, 16);
	assert.equal(result.instruments[0].scores.bull.penalty, 21);
	assert.equal(result.instruments[0].scores.bull.score, 75);
	assert.equal(result.instruments[0].scores.bull.grade, 'B');
});

test('excludes split-adjusted volume from raw turnover but preserves the legacy raw fallback', () => {
	const symbol = fixture();
	for (const bar of symbol.bars) {
		bar.adjustment_policy = 'raw';
		bar.volume = bar.volume_raw!;
		bar.volume_raw = null;
	}
	for (const snapshot of symbol.snapshots) snapshot.price_basis = 'raw';
	const legacy = scan(index, [symbol]);
	assert.equal(legacy.instruments[0].eligibility.median_turnover, 100_000_000);
	for (const bar of symbol.bars) bar.quality_flags.push('split_adjusted_volume');
	const adjusted = scan(index, [symbol]);
	assert.equal(adjusted.instruments[0].eligibility.reason, 'raw_turnover_unavailable');
	assert.deepEqual(adjusted.events, []);
});

test('rejects unavailable raw turnover, low liquidity and gaps in the supplied calendar', () => {
	const symbol = fixture();
	symbol.bars[index].volume_raw = null;
	let result = scan(index, [symbol]);
	assert.equal(result.instruments[0].eligibility.reason, 'raw_turnover_unavailable');
	assert.deepEqual(result.events, []);
	for (const bar of symbol.bars) bar.volume_raw = 49_999;
	result = scan(index, [symbol]);
	assert.equal(result.instruments[0].eligibility.reason, 'below_minimum_turnover');
	assert.equal(result.instruments[0].scores.bull.status, 'unscorable');
	symbol.bars.splice(index - 1, 1);
	result = scan(index, [symbol]);
	assert.equal(result.instruments[0].eligibility.reason, 'insufficient_history');
	assert.deepEqual(result.events, []);
});

test('emits a five-session pullback only on a bullish daily reclaim', () => {
	const symbol = fixture();
	const matches = () =>
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'pullback');
	assert.equal(matches(), true);
	symbol.bars[index].open = symbol.bars[index].close;
	assert.equal(matches(), false);
	symbol.bars[index].open = 100;
	symbol.bars[index - 1].close = 102;
	assert.equal(matches(), false);
});

test('emits accumulation once when 20-session price drift and RVOL first qualify', () => {
	const symbol = fixture();
	symbol.snapshots[index - 1].features.rvol_20 = 0.99;
	symbol.snapshots[index].features.rvol_20 = 1;
	const matches = () =>
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'accumulation');
	assert.equal(matches(), true);
	symbol.snapshots[index].features.return_20_pct = 3.001;
	assert.equal(matches(), false);
	symbol.snapshots[index].features.return_20_pct = 3;
	symbol.snapshots[index - 1].features.rvol_20 = 1;
	assert.equal(matches(), false);
});

test('detects squeeze from prior width compression and the prior Bollinger band', () => {
	const symbol = fixture();
	const prior = symbol.snapshots[index - 1];
	prior.features.bb_width = 0.03;
	prior.features.bb_upper = 109;
	const matches = () =>
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'squeeze');
	assert.equal(matches(), true);
	symbol.bars[index].close = 109;
	assert.equal(matches(), false);
	symbol.bars[index].close = 110;
	prior.features.bb_width = 0.3;
	assert.equal(matches(), false);
});

test('computes momentum and relative-strength entries across the eligible market universe', () => {
	const a = fixture('A');
	const b = fixture('B');
	const excluded = fixture('C');
	for (const row of excluded.bars) row.volume_raw = 0;
	for (const key of [
		'relative_strength_20',
		'relative_strength_60',
		'return_20_pct',
		'return_60_pct'
	]) {
		a.snapshots[index - 1].features[key] = 0;
		a.snapshots[index].features[key] = 10;
		b.snapshots[index - 1].features[key] = 10;
		b.snapshots[index].features[key] = 0;
		excluded.snapshots[index].features[key] = 100;
	}
	const result = scan(index, [excluded, a, b]);
	const matches = result.events.filter(({ strategy_id }) =>
		['relative_strength', 'momentum'].includes(strategy_id)
	);
	assert.deepEqual(
		matches.map(({ instrument_id, strategy_id, direction }) => [
			instrument_id,
			strategy_id,
			direction
		]),
		[
			['A', 'momentum', 'bull'],
			['A', 'relative_strength', 'bull'],
			['B', 'momentum', 'bear'],
			['B', 'relative_strength', 'bear']
		]
	);
	assert.deepEqual(
		result.instruments.map(({ ranks }) => ranks),
		[
			{ relative_strength_percentile: 1, momentum_percentile: 1 },
			{ relative_strength_percentile: 0, momentum_percentile: 0 },
			{ relative_strength_percentile: null, momentum_percentile: null }
		]
	);
	const empty = ['D', 'E', 'F', 'G'].map((instrument_id) => ({
		instrument_id,
		bars: [],
		snapshots: []
	}));
	const context = {
		market: 'JP',
		session: dates[index],
		asOf: `${dates[index]}T23:00:00Z`,
		sessions: dates,
		config
	} as const;
	const { version, ...rest } = config;
	const chunks = [
		prepareV03MarketChunk({ ...context, instruments: [a, ...empty.slice(0, 2)] }),
		prepareV03MarketChunk({ ...context, config: { ...rest, version }, instruments: [b] }),
		prepareV03MarketChunk({ ...context, instruments: [excluded, ...empty.slice(2)] })
	];
	assert.ok(
		chunks.every(({ instruments }) =>
			instruments.every(({ triggers }) =>
				triggers.every(
					({ strategy }) => strategy !== 'relative_strength' && strategy !== 'momentum'
				)
			)
		)
	);
	const joined = finalizeV03Market(JSON.parse(JSON.stringify(chunks.toReversed())));
	assert.deepEqual(
		joined,
		analyzeV03Market({ ...context, instruments: [excluded, a, b, ...empty] })
	);
	assert.deepEqual(
		joined.events.filter(({ strategy_id }) =>
			['relative_strength', 'momentum'].includes(strategy_id)
		),
		matches
	);
	a.snapshots[index - 1].features.relative_strength_20 = 20;
	a.snapshots[index - 1].features.relative_strength_60 = 20;
	assert.equal(
		scan(index, [a, b]).events.some(({ strategy_id }) => strategy_id === 'relative_strength'),
		false
	);
});

test('rejects duplicate instruments and mismatched market chunk contexts', () => {
	const context = {
		market: 'JP',
		session: dates[index],
		asOf: `${dates[index]}T23:00:00Z`,
		sessions: dates,
		config
	} as const;
	const source = prepareV03MarketChunk({ ...context, instruments: [fixture('A')] });
	const duplicate = prepareV03MarketChunk({ ...context, instruments: [fixture('A')] });
	assert.throws(() => finalizeV03Market([source, duplicate]), /unique instrument IDs/i);
	assert.throws(() => finalizeV03Market([]), /at least one market chunk/i);

	for (const different of [
		prepareV03MarketChunk({ ...context, market: 'US', instruments: [fixture('B', 'US')] }),
		prepareV03MarketChunk({ ...context, session: dates[index - 1], instruments: [fixture('B')] }),
		prepareV03MarketChunk({
			...context,
			asOf: `${dates[index]}T23:01:00Z`,
			instruments: [fixture('B')]
		}),
		prepareV03MarketChunk({ ...context, sessions: dates.slice(1), instruments: [fixture('B')] }),
		prepareV03MarketChunk({
			...context,
			config: { ...config, universe_percentile: 0.2 },
			instruments: [fixture('B')]
		})
	]) {
		assert.throws(() => finalizeV03Market([source, different]), /matching market chunk context/i);
	}
});

test('composes ranked chunks with global rank tails, conflict, ties and missing inputs', () => {
	const a = fixture('A');
	const b = fixture('B');
	const c = fixture('C');
	const d = fixture('D');
	const missing = { instrument_id: 'E', bars: [], snapshots: [] };
	for (const [instrument, current, previous] of [
		[a, 10, 0],
		[b, 5, 5],
		[c, 5, 5],
		[d, 0, 10]
	] as const) {
		for (const key of [
			'relative_strength_20',
			'relative_strength_60',
			'return_20_pct',
			'return_60_pct'
		]) {
			instrument.snapshots[index].features[key] = current;
			instrument.snapshots[index - 1].features[key] = previous;
		}
	}
	a.snapshots[index - 1].features.rsi_14 = 71;
	for (let offset = 1; offset <= 3; offset++) {
		a.snapshots[index - offset].features.macd_hist = 2 + offset;
	}
	const input = {
		market: 'JP',
		session: dates[index],
		asOf: `${dates[index]}T23:00:00Z`,
		sessions: dates,
		config
	} as const;
	function rankPair(current: number | null, previous: number | null) {
		return {
			current: { relative_strength_percentile: current, momentum_percentile: current },
			previous: { relative_strength_percentile: previous, momentum_percentile: previous }
		};
	}
	const ranks = new Map([
		['A', rankPair(1, 0)],
		['B', rankPair(0.5, 0.5)],
		['C', rankPair(0.5, 0.5)],
		['D', rankPair(0, 1)],
		['E', rankPair(null, null)]
	]);
	const first = prepareV03MarketChunk({ ...input, instruments: [c, a] });
	const second = prepareV03MarketChunk({ ...input, instruments: [missing, d, b] });
	const ranked = [first, second].map((chunk) =>
		rankedAnalysis.finalizeV03RankedChunk(chunk, ranks)
	);
	const result = rankedAnalysis.mergeV03RankedChunks(first.context, ranked.toReversed());
	assert.equal(
		JSON.stringify(result),
		JSON.stringify(analyzeV03Market({ ...input, instruments: [a, b, c, d, missing] }))
	);
	assert.deepEqual(
		ranked[0].events
			.filter(({ strategy_id }) => ['momentum', 'relative_strength'].includes(strategy_id))
			.map(({ instrument_id, strategy_id, direction }) => [instrument_id, strategy_id, direction]),
		[
			['A', 'momentum', 'bull'],
			['A', 'relative_strength', 'bull']
		]
	);
	assert.equal(result.instruments[0].candidate?.direction, 'conflict');
	assert.deepEqual(
		result.rankings
			.filter(({ instrument_id }) => ['B', 'C'].includes(instrument_id))
			.map(({ instrument_id }) => instrument_id),
		['B', 'C']
	);
	assert.deepEqual(result.instruments[4].ranks, rankPair(null, null).current);
});

test('rejects absent or invalid ranks and refuses to merge incompatible or duplicate ranked chunks', () => {
	const input = {
		market: 'JP',
		session: dates[index],
		asOf: `${dates[index]}T23:00:00Z`,
		sessions: dates,
		config
	} as const;
	const chunk = prepareV03MarketChunk({ ...input, instruments: [fixture('A')] });
	const noPercentiles = { relative_strength_percentile: null, momentum_percentile: null };
	const ranks = new Map([['A', { current: noPercentiles, previous: noPercentiles }]]);
	assert.throws(
		() => rankedAnalysis.finalizeV03RankedChunk(chunk, new Map()),
		/missing or invalid ranks/i
	);
	assert.throws(
		() =>
			rankedAnalysis.finalizeV03RankedChunk(
				chunk,
				new Map([
					[
						'A',
						{ current: { ...noPercentiles, momentum_percentile: 1.01 }, previous: noPercentiles }
					]
				])
			),
		/missing or invalid ranks/i
	);
	const ranked = rankedAnalysis.finalizeV03RankedChunk(chunk, ranks);
	const { context } = chunk;
	assert.throws(
		() =>
			rankedAnalysis.mergeV03RankedChunks({ ...context, asOf: `${dates[index]}T23:01:00Z` }, [
				ranked
			]),
		/matching market chunk context/i
	);
	assert.throws(
		() => rankedAnalysis.mergeV03RankedChunks(context, [ranked, ranked]),
		/unique instrument IDs/i
	);
	assert.throws(
		() =>
			rankedAnalysis.finalizeV03RankedChunk(
				{ ...chunk, context: null as unknown as typeof context },
				ranks
			),
		/market chunk context/i
	);
});

function historicalFrame(
	day: number,
	members: readonly (readonly [string, number])[],
	restatedPrevious?: ReadonlyMap<string, number>
) {
	return prepareV03MarketChunk({
		market: 'JP',
		session: dates[day],
		asOf: `${dates[day]}T23:00:00Z`,
		sessions: dates.slice(0, day + 1),
		config: { ...config, universe_percentile: 0.25 },
		instruments: members.map(([id, value]) => {
			const instrument = fixture(id);
			const revised = restatedPrevious?.get(id);
			for (const field of [
				'relative_strength_20',
				'relative_strength_60',
				'return_20_pct',
				'return_60_pct'
			]) {
				instrument.snapshots[day].features[field] = value;
				instrument.snapshots[day - 1].features[field] = revised ?? value;
			}
			if (revised !== undefined) {
				const availableAt = `${dates[day]}T22:00:00Z`;
				Object.assign(instrument.bars[day - 1], {
					revision: 'corrected',
					available_at: availableAt,
					close: 101
				});
				Object.assign(instrument.snapshots[day - 1], {
					input_revision: 'corrected',
					available_at: availableAt
				});
			}
			return instrument;
		})
	});
}

function rankTailEvents(result: ReturnType<typeof analyzeV03Market>) {
	return result.events
		.filter(({ strategy_id }) => strategy_id === 'relative_strength' || strategy_id === 'momentum')
		.map(({ instrument_id, strategy_id, direction }) => [instrument_id, strategy_id, direction]);
}

test('historical rank tails compare independent shrinking and growing rosters', () => {
	const earlier = historicalFrame(index - 1, [
		['A', 9],
		['B', 3],
		['C', 20]
	]);
	const shrinking = historicalFrame(index, [
		['A', 9],
		['B', 3]
	]);
	const expected = [
		['A', 'momentum', 'bull'],
		['A', 'relative_strength', 'bull']
	];
	const before = structuredClone([earlier, shrinking]);
	assert.deepEqual(
		rankTailEvents(rankedAnalysis.finalizeV03HistoricalMarket(shrinking, earlier)),
		expected
	);
	assert.deepEqual(rankTailEvents(finalizeV03Market([shrinking])), []);
	assert.deepEqual([earlier, shrinking], before);

	const growing = historicalFrame(
		index,
		[
			['A', 9],
			['B', 3],
			['C', 20],
			['D', 2],
			['E', 1]
		],
		new Map([['E', 25]])
	);
	assert.ok(rankTailEvents(finalizeV03Market([growing])).some(([id]) => id === 'E'));
	assert.deepEqual(
		rankTailEvents(rankedAnalysis.finalizeV03HistoricalMarket(growing, earlier)),
		expected
	);
});

test('historical finalization uses the frozen prior rank and treats a missing prior as unknown', () => {
	const prior = historicalFrame(index - 1, [
		['A', 9],
		['B', 3]
	]);
	const today = historicalFrame(
		index,
		[
			['A', 9],
			['B', 3]
		],
		new Map([['A', 0]])
	);
	assert.deepEqual(rankTailEvents(finalizeV03Market([today])), [
		['A', 'momentum', 'bull'],
		['A', 'relative_strength', 'bull'],
		['B', 'momentum', 'bear'],
		['B', 'relative_strength', 'bear']
	]);
	assert.deepEqual(rankTailEvents(rankedAnalysis.finalizeV03HistoricalMarket(today, prior)), []);
	const first = rankedAnalysis.finalizeV03HistoricalMarket(today);
	assert.deepEqual(rankTailEvents(first), []);
	assert.ok(first.events.some(({ strategy_id }) => strategy_id === 'breakout_20'));
	assert.equal(first.instruments[0].ranks.momentum_percentile, 1);
});

test('rejects nonadjacent dates, mismatched historical contexts and duplicate prior members', () => {
	const current = historicalFrame(index, [['A', 9]]);
	const prior = historicalFrame(index - 1, [['A', 9]]);
	const withContext = (overrides: Partial<typeof prior.context>) => ({
		...prior,
		context: { ...prior.context, ...overrides }
	});
	for (const incompatible of [
		historicalFrame(index - 2, [['A', 9]]),
		withContext({ market: 'US' }),
		withContext({ config: { ...prior.context.config, version: 'different-strategy' } }),
		withContext({ config: { ...prior.context.config, universe_percentile: 0.1 } }),
		withContext({ sessions: prior.context.sessions.filter((date) => date !== dates[index - 2]) }),
		withContext({ asOf: `${dates[index]}T23:00:00+00:00` })
	]) {
		assert.throws(
			() => rankedAnalysis.finalizeV03HistoricalMarket(current, incompatible),
			/historical.*context/i
		);
	}
	assert.throws(
		() =>
			rankedAnalysis.finalizeV03HistoricalMarket(
				{ ...current, context: { ...current.context, sessions: [dates[index]] } },
				prior
			),
		/historical.*context/i
	);
	assert.throws(
		() =>
			rankedAnalysis.finalizeV03HistoricalMarket(current, {
				...prior,
				instruments: [...prior.instruments, ...prior.instruments]
			}),
		/unique instrument IDs/i
	);
	assert.throws(
		() =>
			rankedAnalysis.finalizeV03HistoricalMarket(
				{ ...current, instruments: [...current.instruments, ...current.instruments] },
				prior
			),
		/unique instrument IDs/i
	);
	assert.deepEqual(
		rankedAnalysis.finalizeV03HistoricalMarket(
			current,
			withContext({ sessions: prior.context.sessions.slice(1) })
		),
		rankedAnalysis.finalizeV03HistoricalMarket(current, prior)
	);
});

test('publishes divergence only after five right-hand sessions confirm the price pivot', () => {
	const symbol = fixture();
	const earlier = index - 19;
	const pivot = index - 5;
	symbol.bars[earlier].low = 98;
	symbol.bars[pivot].low = 90;
	symbol.snapshots[earlier].features.rsi_14 = 40;
	symbol.snapshots[pivot].features.rsi_14 = 45;
	symbol.bars[index - 2].high = 105;
	symbol.bars[index - 1].close = 106;
	symbol.bars[index - 1].high = 109;

	const reversal = (day: number, source = symbol) =>
		scan(day, [source]).events.find(({ strategy_id }) => strategy_id === 'reversal');
	assert.equal(reversal(index - 1), undefined);
	const event = reversal(index);
	assert.equal(event?.observed_date, dates[index]);
	assert.equal(event?.event_date, dates[pivot]);
	assert.equal(event?.direction, 'bull');
	assert.equal(event?.evidence_ids.length, 1);
	assert.equal(
		reversal(index, {
			bars: [...symbol.bars],
			snapshots: [...symbol.snapshots]
		})?.event_id,
		event?.event_id
	);
	symbol.snapshots[pivot].features.rsi_14 = 40;
	assert.equal(reversal(index), undefined);
});

test('requires a true RSI threshold crossing and three consecutive MACD histogram declines', () => {
	const symbol = fixture();
	const current = symbol.snapshots[index];
	const prior = symbol.snapshots[index - 1];
	prior.features.rsi_14 = 71;
	current.features.rsi_14 = 70;
	for (let offset = 1; offset <= 3; offset++) {
		symbol.snapshots[index - offset].features.macd_hist = 2 + offset;
	}
	const matches = () =>
		scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'exhaustion');
	assert.equal(matches(), true);
	prior.features.rsi_14 = 70;
	assert.equal(matches(), false);
	prior.features.rsi_14 = 71;
	symbol.snapshots[index - 2].features.macd_hist = 3;
	assert.equal(matches(), false);
});

test('starts the reversal window when delayed confirmation becomes visible', () => {
	const symbol = fixture();
	const earlier = index - 24;
	const pivot = index - 14;
	const confirmation = pivot + 5;
	symbol.bars[earlier].low = 98;
	symbol.bars[pivot].low = 90;
	symbol.snapshots[earlier].features.rsi_14 = 40;
	symbol.snapshots[pivot].features.rsi_14 = 45;
	symbol.snapshots[confirmation].available_at = `${dates[index]}T22:00:00Z`;
	symbol.bars[index - 1].high = 109;
	const reversal = (day: number) =>
		scan(day, [symbol]).events.find(({ strategy_id }) => strategy_id === 'reversal');
	assert.equal(reversal(index - 1), undefined);
	assert.equal(reversal(index)?.observed_date, dates[index]);
	assert.equal(reversal(index)?.event_date, dates[pivot]);
});

test('accepts a reversal five trading sessions after observation and expires on the sixth', () => {
	function matches(pivot: number) {
		const symbol = fixture();
		const earlier = index - 24;
		symbol.bars[earlier].low = 98;
		symbol.bars[pivot].low = 90;
		symbol.snapshots[earlier].features.rsi_14 = 40;
		symbol.snapshots[pivot].features.rsi_14 = 45;
		symbol.bars[index - 1].high = 109;
		return scan(index, [symbol]).events.some(({ strategy_id }) => strategy_id === 'reversal');
	}
	assert.equal(matches(index - 10), true);
	assert.equal(matches(index - 11), false);
});

test('applies the price extension penalty only beyond either exact 15 percent boundary', () => {
	const symbol = fixture();
	const current = symbol.bars[index];
	symbol.snapshots[index].features.sma_25 = 100;

	for (const [close, expectedPenalty] of [
		[85, 0],
		[115, 0],
		[84.99, 10],
		[115.01, 10]
	]) {
		current.close = close;
		current.low = Math.min(100, close);
		current.high = Math.max(112, close);
		const { bull, bear } = scan(index, [symbol]).instruments[0].scores;
		assert.equal(bull.penalty, expectedPenalty, `bull with close ${close}`);
		assert.equal(bear.penalty, expectedPenalty, `bear with close ${close}`);
	}
});
