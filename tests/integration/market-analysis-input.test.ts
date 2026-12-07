import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import type {
	ImportedMarketHistory,
	MarketImportStore
} from '../../apps/web/src/lib/server/market-import-store.ts';

const jp: Instrument = {
	id: 'jquants:JP:12340',
	provider: 'jquants',
	symbol: '12340',
	name: 'Test JP stock',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};
const us: Instrument = {
	id: 'eodhd:US:TEST',
	provider: 'eodhd',
	symbol: 'TEST',
	name: 'Test US stock',
	market: 'US',
	mic: 'XNAS',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'stock'
};
const index: Instrument = {
	...us,
	id: 'eodhd:INDX:TEST',
	name: 'Test US index',
	asset: 'index'
};
const jpSession = '2026-12-07';
const jpCutoff = '2026-12-07T09:00:00.000Z';
const usSession = '2026-11-27';
const usCutoff = '2026-11-27T22:00:00.000Z';
const indexCutoff = '2026-11-28T13:00:00.000Z';

type HistoryReader = Pick<MarketImportStore, 'historyAt'>;

const noHistoryRead: HistoryReader = {
	async historyAt() {
		assert.fail('Ineligible requests must return without reading imported history');
	}
};

function syntheticHistory(
	instrument: Instrument,
	session: string,
	observedAt: string
): ImportedMarketHistory {
	const calendar = exchangeSessions(instrument.market, '2025-01-01', session);
	assert.ok(calendar);
	const bars = calendar.slice(-301).map(({ date }, position): Bar => {
		const split = instrument.market === 'JP' && date === session;
		const price = split ? 100 : 200;
		return {
			session: date,
			open: price,
			high: price + 2,
			low: price - 2,
			close: price,
			volume: instrument.asset === 'index' ? null : 500,
			volumeBasis: instrument.asset === 'index' ? undefined : 'raw',
			adjustedClose: null,
			adjustment:
				instrument.market === 'JP'
					? split
						? { factor: 0.5, kind: 'split' }
						: { factor: 1, kind: 'none' }
					: undefined,
			basis: 'raw',
			revision: String(position + 1),
			availableAt: observedAt
		};
	});
	assert.equal(bars.length, 301);
	return {
		instrument,
		bars,
		totalSessions: bars.length,
		limited: false,
		lastObservedAt: observedAt
	};
}

for (const { name, instrument, session, cutoff, state } of [
	{
		name: 'a date outside the exchange calendar coverage',
		instrument: jp,
		session: '2028-01-04',
		cutoff: '2028-01-04T09:00:00.000Z',
		state: 'calendar_unavailable'
	},
	{
		name: 'an exchange holiday',
		instrument: us,
		session: '2026-11-26',
		cutoff: usCutoff,
		state: 'session_closed'
	},
	{
		name: 'a US shortened session before the stock publication buffer ends',
		instrument: us,
		session: usSession,
		cutoff: '2026-11-27T20:59:59.999Z',
		state: 'waiting_for_close'
	},
	{
		name: 'a US index session before the next-morning publication buffer ends',
		instrument: index,
		session: usSession,
		cutoff: '2026-11-28T11:59:59.999Z',
		state: 'waiting_for_close'
	},
	{
		name: 'a session with insufficient exchange calendar warmup',
		instrument: jp,
		session: '2025-01-06',
		cutoff: '2025-01-06T09:00:00.000Z',
		state: 'calendar_history_short'
	}
]) {
	test(`analysis input rejects ${name}`, async () => {
		assert.deepEqual(await prepareMarketAnalysisInput(noHistoryRead, instrument, session, cutoff), {
			preparation: { state, session, requiredSessions: 301, confirmedSessions: 0 }
		});
	});
}

test('analysis input rejects an interior gap in post-publication observations', async () => {
	const history = syntheticHistory(jp, jpSession, '2026-12-07T08:30:00.000Z');
	history.bars.splice(120, 1);
	history.totalSessions = 300;
	const store = { historyAt: async () => history };
	assert.deepEqual(await prepareMarketAnalysisInput(store, jp, jpSession, jpCutoff), {
		preparation: {
			state: 'confirmed_history_short',
			session: jpSession,
			requiredSessions: 301,
			confirmedSessions: 300
		}
	});
});

test('analysis input rejects history truncated by the artifact read limit', async () => {
	const history = syntheticHistory(jp, jpSession, '2026-12-07T08:30:00.000Z');
	history.bars.shift();
	history.limited = true;
	const store = { historyAt: async () => history };
	assert.deepEqual(await prepareMarketAnalysisInput(store, jp, jpSession, jpCutoff), {
		preparation: {
			state: 'history_read_limit',
			session: jpSession,
			requiredSessions: 301,
			confirmedSessions: 301
		}
	});
});

test('verified Japanese split observations produce normalized worker input', async () => {
	const observedAt = '2026-12-07T08:30:00.000Z';
	const history = syntheticHistory(jp, jpSession, observedAt);
	const store: HistoryReader = {
		async historyAt(id, windows, asOf) {
			assert.equal(id, jp.id);
			assert.equal(asOf, jpCutoff);
			assert.equal(windows.length, 301);
			assert.deepEqual(windows.at(-1), {
				session: jpSession,
				notBefore: '2026-12-07T08:00:00.000Z'
			});
			return history;
		}
	};
	const result = await prepareMarketAnalysisInput(store, jp, jpSession, jpCutoff);
	assert.deepEqual(result.preparation, {
		state: 'bars_ready',
		session: jpSession,
		requiredSessions: 301,
		confirmedSessions: 301
	});
	const { input } = result;
	assert.ok(input);
	assert.equal(input.as_of, observedAt);
	assert.equal(input.instruments.length, 1);
	assert.equal(input.instruments[0].id, jp.id);
	assert.equal(input.benchmark_bars, undefined);
	assert.deepEqual(input.calendar.at(-1), {
		date: jpSession,
		closes_at: '2026-12-07T06:30:00.000Z'
	});
	const { bars } = input.instruments[0];
	assert.deepEqual(
		bars.map(({ session }) => session),
		input.calendar.map(({ date }) => date)
	);
	assert.deepEqual(bars[0], {
		instrument_id: jp.id,
		market: 'JP',
		session: history.bars[0].session,
		provider: 'jquants',
		revision: 'jquants-split-v1:0.5:1',
		available_at: observedAt,
		currency: 'JPY',
		adjustment_policy: 'split_adjusted',
		open: 100,
		high: 101,
		low: 99,
		close: 100,
		volume: 1000,
		open_raw: 200,
		high_raw: 202,
		low_raw: 198,
		close_raw: 200,
		volume_raw: 500,
		quality_flags: ['verified_price_adjustment', 'split_adjusted_volume', 'jquants_split_factor']
	});
	assert.equal(bars.at(-1)?.volume, 500);
});

test('a US stock with complete raw history is ineligible for analysis', async () => {
	const history = syntheticHistory(us, usSession, usCutoff);
	const store: HistoryReader = {
		async historyAt(_id, windows) {
			assert.deepEqual(windows.at(-1), {
				session: usSession,
				notBefore: '2026-11-27T21:00:00.000Z'
			});
			return history;
		}
	};
	assert.deepEqual(await prepareMarketAnalysisInput(store, us, usSession, usCutoff), {
		preparation: {
			state: 'adjustment_unverified',
			session: usSession,
			requiredSessions: 301,
			confirmedSessions: 301
		},
		splitCoverage: {
			window: {
				from: history.bars[0].session,
				to: usSession,
				notBefore: '2026-11-27T21:00:00.000Z'
			},
			observation: null
		}
	});
});

test('a US index with complete raw history is available only as benchmark input', async () => {
	const history = syntheticHistory(index, usSession, indexCutoff);
	const store: HistoryReader = {
		async historyAt(_id, windows) {
			assert.deepEqual(windows.at(-1), {
				session: usSession,
				notBefore: '2026-11-28T12:00:00.000Z'
			});
			return history;
		}
	};
	const result = await prepareMarketAnalysisInput(store, index, usSession, indexCutoff);
	assert.equal(result.preparation.state, 'benchmark_ready');
	const { input } = result;
	assert.ok(input?.benchmark_bars);
	assert.equal(input.as_of, indexCutoff);
	assert.deepEqual(input.instruments, []);
	assert.deepEqual(input.calendar.at(-1), {
		date: usSession,
		closes_at: '2026-11-27T18:00:00.000Z'
	});
	assert.deepEqual(
		input.benchmark_bars.map(({ session }) => session),
		input.calendar.map(({ date }) => date)
	);
	assert.ok(
		input.benchmark_bars.every(
			(bar) =>
				bar.instrument_id === index.id &&
				bar.adjustment_policy === 'raw' &&
				bar.volume === null &&
				bar.quality_flags.includes('missing_volume')
		)
	);
});

function usSplitFixture() {
	const history = syntheticHistory(us, usSession, '2026-11-27T21:03:00.000Z');
	const observedAt = '2026-11-27T21:30:00.000Z';
	const confirmedAt = '2026-11-27T21:35:00.000Z';
	const from = history.bars[0].session;
	const revision = 'a'.repeat(64);
	const stockProof = {
		instrumentId: us.id,
		from,
		to: usSession,
		observedAt,
		confirmedAt,
		observationOrder: 7,
		revision,
		requests: 1 as const,
		events: [
			{ session: history.bars[1].session, priceFactor: 2 },
			{ session: usSession, priceFactor: 0.5 }
		]
	};
	const store: HistoryReader = { historyAt: async () => history };
	return { history, confirmedAt, from, stockProof, store };
}

test('a confirmed US split window adjusts only earlier OHLC, withholds volume and pins availability', async () => {
	const { confirmedAt, from, stockProof, store } = usSplitFixture();
	const result = await prepareMarketAnalysisInput(store, us, usSession, usCutoff, {
		async analysisCoverage(id, window, asOf) {
			assert.equal(id, us.id);
			assert.deepEqual(window, { from, to: usSession, notBefore: '2026-11-27T21:00:00.000Z' });
			assert.equal(asOf, usCutoff);
			return stockProof;
		}
	});
	assert.equal(result.preparation.state, 'bars_ready');
	assert.equal(result.splitCoverage?.observation?.revision, stockProof.revision);
	assert.equal(result.input?.as_of, confirmedAt);
	const bars = result.input?.instruments[0].bars;
	assert.ok(bars);
	assert.deepEqual([bars[0].close, bars[1].close, bars.at(-1)?.close], [200, 100, 200]);
	assert.ok(bars.every((bar) => bar.close_raw === 200 && bar.available_at === confirmedAt));
	assert.ok(bars.every((bar) => bar.volume === null && bar.volume_raw === null));
	assert.ok(
		bars.every(
			({ quality_flags }) =>
				quality_flags.includes('unverified_volume_basis') &&
				quality_flags.includes('missing_volume') &&
				quality_flags.includes('verified_price_adjustment')
		)
	);
	const empty = await prepareMarketAnalysisInput(store, us, usSession, usCutoff, {
		analysisCoverage: async () => ({ ...stockProof, events: [] })
	});
	assert.ok(empty.input?.instruments[0].bars.every(({ close }) => close === 200));
	const later = await prepareMarketAnalysisInput(store, us, usSession, '2026-12-01T00:00:00.000Z', {
		analysisCoverage: async () => ({
			...stockProof,
			to: '2026-11-30',
			observedAt: '2026-11-30T22:10:00.000Z',
			confirmedAt: '2026-11-30T22:11:00.000Z',
			events: [...stockProof.events, { session: '2026-11-30', priceFactor: 0.25 }]
		})
	});
	assert.deepEqual(
		later.input?.instruments[0].bars.map(({ close }) => close),
		bars.map(({ close }) => close)
	);
});

test('fails closed on missing, unconfirmed, too early or future split evidence and malformed source rows', async () => {
	const { from, stockProof, store } = usSplitFixture();
	for (const observation of [
		null,
		{ ...stockProof, confirmedAt: null },
		{ ...stockProof, confirmedAt: '2026-11-27T22:00:00.000001Z' },
		{ ...stockProof, observedAt: '2026-11-27T20:59:59.999Z' },
		{ ...stockProof, to: '2026-11-26', events: [] },
		{ ...stockProof, events: [{ session: '2026-11-26', priceFactor: 0.5 }] },
		{ ...stockProof, events: [{ session: usSession, priceFactor: -1 }] },
		{ ...stockProof, events: [...stockProof.events, stockProof.events[0]] }
	]) {
		const result = await prepareMarketAnalysisInput(store, us, usSession, usCutoff, {
			analysisCoverage: async () => observation
		});
		assert.equal(result.preparation.state, 'adjustment_unverified');
		assert.equal(result.splitCoverage?.window.from, from);
		assert.equal(result.input, undefined);
	}
	const { history } = usSplitFixture();
	history.bars[0].basis = 'total_return_adjusted';
	const unverifiable = await prepareMarketAnalysisInput(
		{ historyAt: async () => history },
		us,
		usSession,
		usCutoff,
		{
			analysisCoverage: async () => stockProof
		}
	);
	assert.equal(unverifiable.preparation.state, 'adjustment_unverified');
});
