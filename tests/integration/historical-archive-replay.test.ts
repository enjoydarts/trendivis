import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Bar, FeatureSnapshot, Instrument } from '@trendivis/contracts';
import { prepareV03MarketChunk, finalizeV03Market, V03_ANALYSIS_CONFIG } from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	normalizeJapaneseSplitHistory,
	normalizeV03Bars
} from '@trendivis/providers';
import type { MarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { OFFLINE_FEATURE_VERSION } from '../../apps/web/src/lib/server/v03/fixture.ts';
import {
	replayHistoricalArchive,
	type ArchivedReplayInput,
	type HistoricalArchiveReplay
} from '../../apps/web/src/lib/server/v03/historical-archive-replay.ts';

const a = 'jquants:000A0';
const b = 'jquants:000B0';
const c = 'jquants:000C0';
const topix = 'jquants:TOPIX';
const earlierDate = '2026-12-01';
const laterDate = '2026-12-02';
const minted: Readonly<Record<string, number>> = {
	[a]: 0.0008,
	[b]: 0.0004,
	[c]: 0.0012,
	[topix]: 0.0002
};
const timeStep = (hours: number, minutes = 0) => (hours * 60 + minutes) * 60_000;
const image = process.env.TRENDIVIS_ARCHIVED_REPLAY_TEST_IMAGE;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function marketInstrument(id: string): Instrument {
	return {
		id,
		provider: 'jquants',
		symbol: id.slice('jquants:'.length),
		name: id,
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: id === topix ? 'index' : 'stock'
	};
}

function wires() {
	const schedule = exchangeSessions('JP', exchangeCalendarCoverage('JP').from, '2026-12-07');
	assert.ok(schedule);
	const calendar = schedule;
	const laterIndex = calendar.findIndex(({ date }) => date === laterDate);
	const firstIndex = laterIndex - 301;
	function build(date: string, roster: string[]): MarketAnalysisInput {
		const end = calendar.findIndex((day) => day.date === date);
		const sessions = calendar.slice(end - 300, end + 1);
		assert.equal(sessions.length, 301);
		const series = (id: string) =>
			sessions.map(({ date: session, closesAt }, offset): Bar => {
				const globalIndex = end - 300 - firstIndex + offset;
				const close = 1000 * (1 + minted[id]) ** globalIndex;
				return {
					session,
					availableAt: new Date(Date.parse(closesAt) + timeStep(1, 31)).toISOString(),
					revision: `synthetic-archive:${id}:${session}`,
					open: close - 1,
					high: close + 1,
					low: close - 2,
					close,
					volume: id === topix ? null : 120_000,
					volumeBasis: 'raw',
					basis: 'raw',
					adjustedClose: null,
					adjustment: { factor: 1, kind: 'none' }
				};
			});
		return {
			as_of: `${date}T09:00:00.000Z`,
			calendar: sessions.map(({ date, closesAt }) => ({ date, closes_at: closesAt })),
			instruments: roster.map((id) => {
				const bars = normalizeJapaneseSplitHistory(marketInstrument(id), series(id));
				assert.ok(bars);
				return { id, bars };
			}),
			benchmark_bars: normalizeV03Bars(marketInstrument(topix), series(topix))
		};
	}
	return {
		earlier: build(earlierDate, [c, a, b]),
		later: build(laterDate, [b, a]),
		gap: build('2026-12-04', [a, b])
	};
}

function archived(frame: MarketAnalysisInput, id: string, pretty = false): ArchivedReplayInput {
	return {
		frameId: id.repeat(64),
		bytes: new TextEncoder().encode(JSON.stringify(frame, null, pretty ? 2 : 0))
	};
}

const featureColumns = [
	'sma_5',
	'sma_20',
	'sma_25',
	'sma_50',
	'sma_75',
	'sma_200',
	'ema_12',
	'ema_26',
	'ema_50',
	'rsi_14',
	'macd_line',
	'macd_signal',
	'macd_hist',
	'adx_14',
	'di_plus_14',
	'di_minus_14',
	'supertrend',
	'stoch_k',
	'stoch_d',
	'bb_upper',
	'bb_mid',
	'bb_lower',
	'bb_width',
	'atr_14',
	'atr_pct',
	'obv',
	'mfi_14',
	'rvol_20',
	'donchian_high_20',
	'donchian_low_20',
	'donchian_high_55',
	'donchian_low_55',
	'high_252',
	'low_252',
	'roc_5',
	'roc_20',
	'roc_60',
	'return_20_pct',
	'return_60_pct',
	'relative_strength_20',
	'relative_strength_60',
	'max_drawdown_60',
	'max_drawdown_252'
] as const;

function syntheticReceipt(wire: MarketAnalysisInput) {
	const snapshots: Record<string, FeatureSnapshot[]> = {};
	for (const { id, bars } of wire.instruments) {
		const rate = minted[id] * 1000;
		let available = 0;
		snapshots[id] = bars.map((bar, index) => {
			available = Math.max(
				available,
				Date.parse(bar.available_at),
				Date.parse(wire.calendar[index].closes_at),
				Date.parse(wire.benchmark_bars![index].available_at)
			);
			return {
				instrument_id: id,
				market: 'JP',
				session: bar.session,
				available_at: new Date(available).toISOString(),
				feature_version: OFFLINE_FEATURE_VERSION,
				input_revision: `sha256:${hash(bar.revision)}`,
				price_basis: 'split_adjusted',
				features: Object.fromEntries(featureColumns.map((key) => [key, rate])),
				validity: Object.fromEntries(featureColumns.map((key) => [key, true])),
				unavailable_reasons: {},
				quality_flags: []
			};
		});
	}
	return { snapshots, failures: {} as Record<string, string>, partitions: [], elapsedMs: 95 };
}

function tailEvents(analysis: HistoricalArchiveReplay['frames'][number]['analysis']) {
	return analysis.events.filter(
		({ strategy_id }) => strategy_id === 'relative_strength' || strategy_id === 'momentum'
	);
}

function assertHistoricalRanks(
	result: HistoricalArchiveReplay,
	earlier: MarketAnalysisInput,
	later: MarketAnalysisInput,
	inputs: ArchivedReplayInput[]
) {
	assert.equal(result.version, 1);
	assert.equal(result.market, 'JP');
	assert.equal(result.universe, 'selected_archived_roster');
	assert.equal(result.featureVersion, OFFLINE_FEATURE_VERSION);
	assert.equal(result.strategyVersion, V03_ANALYSIS_CONFIG.version);
	assert.equal(result.configurationSha256, hash(JSON.stringify(V03_ANALYSIS_CONFIG)));
	assert.equal(result.frames.length, 2);
	const [prior, current] = result.frames;
	assert.deepEqual(
		result.frames.map(({ frameId, inputSha256, session, asOf, previousFrameId, roster }) => ({
			frameId,
			inputSha256,
			session,
			asOf,
			previousFrameId,
			roster
		})),
		[
			{
				frameId: inputs[0].frameId,
				inputSha256: hash(inputs[0].bytes),
				session: earlierDate,
				asOf: earlier.as_of,
				previousFrameId: null,
				roster: [a, b, c]
			},
			{
				frameId: inputs[1].frameId,
				inputSha256: hash(inputs[1].bytes),
				session: laterDate,
				asOf: later.as_of,
				previousFrameId: inputs[0].frameId,
				roster: [a, b]
			}
		]
	);
	assert.deepEqual(prior.analysis.instruments.find((row) => row.instrument_id === a)?.ranks, {
		relative_strength_percentile: 0.5,
		momentum_percentile: 0.5
	});
	assert.deepEqual(current.analysis.instruments.find((row) => row.instrument_id === a)?.ranks, {
		relative_strength_percentile: 1,
		momentum_percentile: 1
	});
	assert.deepEqual(tailEvents(prior.analysis), []);
	assert.deepEqual(
		tailEvents(current.analysis).map(({ instrument_id, strategy_id, direction }) => [
			instrument_id,
			strategy_id,
			direction
		]),
		[
			[a, 'momentum', 'bull'],
			[a, 'relative_strength', 'bull']
		]
	);
	assert.ok(
		tailEvents(current.analysis).every(
			({ observed_date, observed_at, data_revision }) =>
				observed_date === laterDate &&
				observed_at === later.as_of &&
				data_revision ===
					current.analysis.instruments.find((row) => row.instrument_id === a)?.snapshot
						?.input_revision
		)
	);
}

test('replays adjacent frames against independently frozen historical rosters and exact input bytes', async () => {
	const { earlier, later } = wires();
	const inputs = [archived(earlier, 'a', true), archived(later, 'b')];
	const orderedCalls: string[] = [];
	async function* frames() {
		yield inputs[0];
		assert.deepEqual(orderedCalls, [earlier.as_of]);
		yield inputs[1];
	}
	const report = await replayHistoricalArchive(frames(), async (input) => {
		orderedCalls.push(input.as_of);
		return syntheticReceipt(input);
	});
	assertHistoricalRanks(report, earlier, later, inputs);
	assert.deepEqual(orderedCalls, [earlier.as_of, later.as_of]);
	assert.deepEqual(
		report,
		await replayHistoricalArchive(inputs, async (wire) => ({
			...syntheticReceipt(wire),
			elapsedMs: 35
		}))
	);
	const currentFeatures = syntheticReceipt(later).snapshots;
	const recalculatePriorFromCurrent = finalizeV03Market([
		prepareV03MarketChunk({
			market: 'JP',
			session: laterDate,
			asOf: later.as_of,
			sessions: later.calendar.map(({ date }) => date),
			instruments: later.instruments.map(({ id, bars }) => ({
				instrument_id: id,
				bars,
				snapshots: currentFeatures[id]
			}))
		})
	]);
	assert.deepEqual(tailEvents(recalculatePriorFromCurrent), []);
});

test('rejects missing, failed, unexpected or temporally invalid worker receipts', async (t) => {
	const { earlier } = wires();
	const inputs = [archived(earlier, 'a')];
	type Receipt = ReturnType<typeof syntheticReceipt>;
	const cases: [string, (receipt: Receipt) => unknown][] = [
		['empty response', () => null],
		['missing snapshots', ({ failures }) => ({ failures })],
		[
			'missing symbol',
			(receipt) => {
				delete receipt.snapshots[a];
				return receipt;
			}
		],
		[
			'worker failure',
			(receipt) => {
				delete receipt.snapshots[a];
				receipt.failures[a] = 'feature_input_invalid';
				return receipt;
			}
		],
		[
			'unknown symbol',
			(receipt) => {
				receipt.snapshots['jquants:99990'] = [];
				return receipt;
			}
		],
		[
			'duplicate session',
			(receipt) => {
				receipt.snapshots[a][1] = receipt.snapshots[a][0];
				return receipt;
			}
		],
		[
			'future snapshot',
			(receipt) => {
				receipt.snapshots[a].at(-1)!.available_at = '2026-12-01T09:00:00.000001Z';
				return receipt;
			}
		]
	];
	for (const [name, manipulate] of cases) {
		await t.test(name, () =>
			assert.rejects(
				replayHistoricalArchive(inputs, async (wire) => manipulate(syntheticReceipt(wire)))
			)
		);
	}
});

test('rejects invalid, nonadjacent and conflicting archived frames', async (t) => {
	const { earlier, later, gap } = wires();
	const invalidInputs: [string, (input: MarketAnalysisInput) => void][] = [
		[
			'bad UTC cutoff',
			(input) => {
				input.as_of = '2026-12-02T09:00:00+09:00';
			}
		],
		[
			'pre-confirmation cutoff',
			(input) => {
				input.as_of = '2026-12-02T07:59:59.999Z';
			}
		],
		[
			'cutoff at next JP open',
			(input) => {
				input.as_of = '2026-12-03T00:00:00.000Z';
			}
		],
		[
			'missing interior market day',
			(input) => {
				input.calendar[80].date = '2025-01-05';
			}
		],
		[
			'raw stock price basis',
			(input) => {
				for (const bar of input.instruments[0].bars) bar.adjustment_policy = 'raw';
			}
		],
		[
			'non-TOPIX benchmark',
			(input) => {
				for (const bar of input.benchmark_bars!) bar.instrument_id = 'jquants:99990';
			}
		],
		[
			'duplicate stock input',
			(input) => {
				input.instruments.push(input.instruments[0]);
			}
		],
		[
			'bar after cutoff by one microsecond',
			(input) => {
				input.instruments[0].bars.at(-1)!.available_at = '2026-12-02T09:00:00.000001Z';
			}
		]
	];
	for (const [name, manipulate] of invalidInputs) {
		await t.test(name, async () => {
			const malformed = structuredClone(later);
			manipulate(malformed);
			let calls = 0;
			await assert.rejects(
				replayHistoricalArchive([archived(malformed, 'b')], async (wire) => {
					calls++;
					return syntheticReceipt(wire);
				})
			);
			assert.equal(calls, 0, 'invalid input must not reach the batch calculator');
		});
	}
	for (const [name, inputs] of [
		['reversed order', [archived(later, 'b'), archived(earlier, 'a')]],
		['missing decision day', [archived(earlier, 'a'), archived(gap, 'c')]],
		['duplicate ID on adjacent sessions', [archived(earlier, 'a'), archived(later, 'a')]]
	] as const) {
		await t.test(name, () =>
			assert.rejects(replayHistoricalArchive(inputs, async (wire) => syntheticReceipt(wire)))
		);
	}
});

function offlineCalculate(wire: MarketAnalysisInput): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			'docker',
			[
				'run',
				'--rm',
				'--pull=never',
				'--network',
				'none',
				'-i',
				image!,
				'python',
				'-m',
				'engine.batch_runner'
			],
			{ encoding: 'utf8', maxBuffer: 10_000_000, timeout: 110_000 },
			(error, stdout) => {
				if (error) return reject(error);
				try {
					resolve(JSON.parse(stdout));
				} catch (cause) {
					reject(cause);
				}
			}
		);
		child.stdin?.on('error', reject);
		child.stdin?.end(JSON.stringify(wire));
	});
}

test(
	'optional offline Python batch acceptance for archived-roster rank crossings',
	{
		skip: !image,
		timeout: 120_000
	},
	async () => {
		const { earlier, later } = wires();
		const inputs = [archived(earlier, 'a'), archived(later, 'b')];
		const result = await replayHistoricalArchive(inputs, offlineCalculate);
		assertHistoricalRanks(result, earlier, later, inputs);
	}
);
