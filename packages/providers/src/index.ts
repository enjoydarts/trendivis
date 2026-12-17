import type {
	Asset,
	Bar,
	Capability,
	DailyBatchItem,
	DailyBatchProvider,
	Instrument,
	Market,
	MarketDataProvider,
	Session
} from '@trendivis/contracts';
import { FIXTURE_CUTOFF, fixtureCalendar, marketConfig } from './calendar.ts';
import { fixtureJapaneseName } from './names.ts';
import { type CsvMetadata, parseFixtureCsv, validateBar } from './csv.ts';

export { FIXTURE_CUTOFF, FIXTURE_EVALUATION, fixtureCalendar } from './calendar.ts';
export { parseFixtureCsv } from './csv.ts';
export { normalizeV03Bars, validateNormalizedBars } from './normalize-v03.ts';
export { fetchDailyMarketIndices } from './market-index-bulk.ts';
export type { DailyMarketIndexResult, DailyMarketIndexRow } from './market-index-bulk.ts';

export const FIXTURE_REVISION = 'synthetic-v1';
const metadata = { revision: FIXTURE_REVISION, basis: 'raw' } as const;
const pageSize = 2;

interface Scenario {
	instrument: Instrument;
	trend: 1 | -1 | 0;
	events: readonly number[];
	omitLatest: boolean;
}

function scenario(
	market: Market,
	id: number,
	symbol: string,
	name: string,
	asset: Asset,
	trend: Scenario['trend'],
	events: readonly number[],
	omitLatest = false
): Scenario {
	const { mic, currency, timezone } = marketConfig[market];
	const provider = market === 'US' ? 'eodhd-fixture' : 'jquants-fixture';
	const japaneseName = fixtureJapaneseName(provider, symbol);
	return {
		instrument: {
			id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
			provider,
			symbol,
			name,
			localizedNames: japaneseName ? { en: name, ja: japaneseName } : { en: name },
			market,
			mic,
			currency,
			timezone,
			asset
		},
		trend,
		events,
		omitLatest
	};
}

const scenarios: Record<Market, readonly Scenario[]> = {
	US: [
		scenario('US', 1, 'AXM', 'Axiom Materials', 'stock', 1, [220, 254, 277]),
		scenario('US', 2, 'NSTR', 'Northstar Robotics', 'stock', -1, [222, 258, 277]),
		scenario('US', 3, 'VLTA', 'Voltara Energy', 'stock', 1, [244, 271]),
		scenario('US', 4, 'SIMX', 'Summit Market Index', 'index', 0, []),
		scenario('US', 5, 'ORBT', 'Orbit Systems', 'stock', 1, [247], true)
	],
	JP: [
		scenario('JP', 6, '706A', 'Kogane Instruments', 'stock', 1, [221, 258, 277]),
		scenario('JP', 7, '951Q', 'Minato Grid', 'stock', -1, [223, 249, 277]),
		scenario('JP', 8, '325Q', 'Hoshino Transport', 'stock', 1, [238, 272]),
		scenario('JP', 9, '881Q', 'Sazanami Holdings', 'stock', 0, []),
		scenario('JP', 10, '414Q', 'Akatsuki Fiber', 'stock', -1, [253], true)
	]
};

function priceAt(item: Scenario, index: number): number {
	const base = 100 + item.trend * (index * 0.12 + 0.85 * Math.sin(index * 0.19));
	const wave = 0.16 * Math.sin(index * 0.53);
	const shift = item.events.reduce((move, event) => {
		const distance = index - event;
		if (distance >= -6 && distance < 0) return move - item.trend * (8 + distance);
		if (distance >= 0 && distance < 7) return move + item.trend * (19 - distance * 2.2);
		return move;
	}, 0);
	return (base + wave + shift) * (item.instrument.market === 'JP' ? 26 : 1);
}

function fixtureHistory(item: Scenario, calendar: readonly Session[]): Bar[] {
	const scale = item.instrument.market === 'JP' ? 26 : 1;
	const round = (value: number) => Math.round(value * 100) / 100;
	return calendar.flatMap(({ date, closesAt }, index) => {
		if (item.omitLatest && date === FIXTURE_CUTOFF[item.instrument.market].date) return [];
		const close = priceAt(item, index);
		const open = close + Math.sin(index * 0.91) * 0.42 * scale;
		const baseline = 98_000 + ((index * 139) % 9_000);
		return [
			{
				session: date,
				availableAt: closesAt,
				open: round(open),
				high: round(Math.max(open, close) + 0.46 * scale),
				low: round(Math.min(open, close) - 0.48 * scale),
				close: round(close),
				volume:
					item.instrument.asset === 'index'
						? null
						: item.events.includes(index)
							? baseline * 3
							: item.omitLatest && index === 250
								? null
								: baseline,
				adjustedClose: null,
				...metadata
			}
		];
	});
}

function dataProvider(
	instruments: readonly Instrument[],
	histories: ReadonlyMap<string, Bar[]>,
	bulk: boolean
): MarketDataProvider {
	const capabilities: Capability = {
		history: true,
		bulk,
		news: false,
		fundamentals: false,
		externalAI: false,
		publicDisplay: true,
		maxHistoryDays: null
	};
	return {
		capabilities: () => Promise.resolve({ ...capabilities }),
		instruments(cursor) {
			if (cursor !== undefined) return Promise.reject(new Error('Invalid instrument cursor'));
			return Promise.resolve({ items: instruments.map((instrument) => ({ ...instrument })) });
		},
		bars(instrument, from, to) {
			const stored = instruments.find(({ id }) => id === instrument.id);
			if (!stored || stored.symbol !== instrument.symbol || stored.market !== instrument.market) {
				return Promise.reject(new Error('Unknown fixture instrument'));
			}
			if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
				return Promise.reject(new Error('Invalid fixture date range'));
			}
			return Promise.resolve(
				(histories.get(stored.id) ?? [])
					.filter(({ session }) => session >= from && session <= to)
					.map((bar) => ({ ...bar }))
			);
		},
		estimateCalls: () => 0
	};
}

export function createCsvFixtureProvider(
	csv: string,
	instruments: readonly Instrument[],
	calendar: readonly Session[],
	options: CsvMetadata
): MarketDataProvider {
	return dataProvider(instruments, parseFixtureCsv(csv, instruments, calendar, options), false);
}

export function createUsFixtureProvider(): MarketDataProvider {
	const calendar = fixtureCalendar('US');
	const rows = scenarios.US.flatMap((item) =>
		fixtureHistory(item, calendar).map((bar) =>
			[
				item.instrument.symbol,
				bar.session,
				bar.open,
				bar.high,
				bar.low,
				bar.close,
				bar.volume,
				bar.adjustedClose
			].join(',')
		)
	);
	return createCsvFixtureProvider(
		['symbol,date,open,high,low,close,volume,adjusted_close', ...rows].join('\n'),
		scenarios.US.map(({ instrument }) => instrument),
		calendar,
		metadata
	);
}

export function createJpFixtureProvider(): DailyBatchProvider {
	const calendar = fixtureCalendar('JP');
	const instruments = scenarios.JP.map(({ instrument }) => instrument);
	const histories = new Map(
		scenarios.JP.map((item) => [item.instrument.id, fixtureHistory(item, calendar)])
	);
	const batches = new Map<string, DailyBatchItem[]>();
	for (const instrument of instruments) {
		for (const bar of histories.get(instrument.id) ?? []) {
			const batch = batches.get(bar.session) ?? [];
			batch.push({ instrument, bar });
			batches.set(bar.session, batch);
		}
	}

	function pageCursor(date: string, offset: number) {
		return btoa(`fixture-daily:${date}:${offset}`);
	}

	return {
		...dataProvider(instruments, histories, true),
		dailyBatch(date, cursor) {
			if (
				!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
				Number.isNaN(Date.parse(date)) ||
				new Date(date).toISOString().slice(0, 10) !== date
			) {
				return Promise.reject(new Error('Invalid daily fixture session'));
			}
			const batch = batches.get(date) ?? [];
			const offsets = batch
				.map((_, index) => index)
				.filter((index) => index > 0 && index % pageSize === 0);
			const offset =
				cursor === undefined ? 0 : offsets.find((index) => pageCursor(date, index) === cursor);
			if (offset === undefined) return Promise.reject(new Error('Invalid daily fixture cursor'));
			const items = batch
				.slice(offset, offset + pageSize)
				.map(({ instrument, bar }) => ({ instrument: { ...instrument }, bar: { ...bar } }));
			const next = offset + pageSize;
			return Promise.resolve(
				next < batch.length ? { items, cursor: pageCursor(date, next) } : { items }
			);
		}
	};
}

export async function collectDailyBatch(
	provider: DailyBatchProvider,
	session: string
): Promise<{ items: DailyBatchItem[]; pages: number }> {
	const items: DailyBatchItem[] = [];
	const cursors = new Set<string>();
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await provider.dailyBatch(session, cursor);
		for (const item of page.items) {
			if (item.instrument.market !== 'JP' || item.bar.session !== session) {
				throw new Error('Mismatched daily fixture page');
			}
			validateBar(item.bar);
			if (seen.has(item.instrument.id))
				throw new Error('Duplicate instrument in daily fixture batch');
			seen.add(item.instrument.id);
			items.push(item);
		}
		cursor = page.cursor;
		if (cursor !== undefined) {
			if (!cursor || cursors.has(cursor) || cursors.size >= 99)
				throw new Error('Invalid fixture pagination cursor');
			cursors.add(cursor);
		}
	} while (cursor !== undefined);
	return { items, pages: cursors.size + 1 };
}

export { createEodhdProvider, eodhdTicker } from './eodhd.ts';
export {
	createEodhdInsightsClient,
	type EodhdInsightClient,
	type EodhdInsightsOptions,
	type EodhdUsListing,
	type EodhdUsLiveQuote
} from './eodhd-insights.ts';
export {
	createEodhdSplitReader,
	type EodhdSplitEvent,
	type EodhdSplitObservation
} from './eodhd-splits.ts';
export { createJQuantsProvider, jQuantsIssueCode } from './jquants.ts';
export { fetchJquantsCalendarYear } from './jquants-calendar-year.ts';
export { fetchNyseCalendarYear } from './nyse-future-calendar.ts';
export { isProviderSession, ProviderError } from './live-http.ts';
export {
	exchangeCalendarCoverage,
	exchangeSessions,
	type ExchangeCalendarYear,
	type ExchangeCalendarYears
} from './exchange-calendar.ts';
export { marketConfig } from './calendar.ts';
export { normalizeJapaneseSplitHistory } from './split-adjustment.ts';
export {
	fetchMarketHistory,
	marketPreviewRequest,
	previewMarketHistory
} from './provider-preview.ts';
export {
	CSV_PRICE_LIMITS,
	CsvPriceParseError,
	parseOwnerCsv,
	parseOwnerCsvMetadata,
	type CsvPriceIssue,
	type OwnerCsvMetadata,
	type OwnerCsvMetadataInput,
	type OwnerCsvRow,
	type ParsedCsvPrices
} from './owner-csv.ts';
export {
	JQUANTS_BACKFILL_CALENDAR_LIMITS,
	JquantsBackfillCalendarError,
	jquantsBackfillEligibleRange,
	parseJquantsBackfillCalendarCsv,
	validateJquantsBackfillRange,
	type JquantsBackfillCalendarEvidence,
	type JquantsBackfillDateRange,
	type JquantsBackfillProfile
} from './jquants-backfill-calendar.ts';
