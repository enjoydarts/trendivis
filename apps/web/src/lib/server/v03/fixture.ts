import type { Bar, Instrument, Market, NormalizedBar, Session } from '@trendivis/contracts';
import {
	collectDailyBatch,
	createJpFixtureProvider,
	createUsFixtureProvider,
	fixtureCalendar,
	normalizeV03Bars
} from '@trendivis/providers';

export const OFFLINE_FEATURE_VERSION = 'features-v03-local-v1';
const FIXTURE_SIGNAL_INDEX = 320;
const FIXTURE_DATASET_VERSION = 'synthetic-v03-v1';

export interface FixtureInstrumentHistory {
	instrument: Instrument;
	bars: Bar[];
}

export interface AnalysisFixtureInput {
	version: string;
	market: Market;
	session: string;
	asOf: string;
	calendar: Session[];
	histories: FixtureInstrumentHistory[];
	benchmark: FixtureInstrumentHistory;
	pagination: { requests: number; complete: boolean };
}

export class FixtureInputError extends Error {}

function reprice(bar: Bar, close: number, volume: number): Bar {
	return {
		...bar,
		close,
		high: Math.max(bar.high, bar.open, close) + close * 0.003,
		low: Math.min(bar.low, bar.open, close) * 0.997,
		volume,
		revision: FIXTURE_DATASET_VERSION
	};
}

function benchmarkBars(template: Instrument, calendar: Session[]): FixtureInstrumentHistory {
	const instrument: Instrument = {
		...template,
		id: `benchmark-${template.market}`,
		name: template.market === 'JP' ? 'Fixture Japan Index' : 'Fixture US Index',
		localizedNames: {
			en: template.market === 'JP' ? 'Fixture Japan Index' : 'Fixture US Index',
			ja: template.market === 'JP' ? '架空日本株指数' : '架空米国株指数'
		},
		symbol: `INDEX-${template.market}`,
		asset: 'index'
	};
	return {
		instrument,
		bars: calendar.map(({ date, closesAt }, index) => {
			const close = 120 + index * 0.04 + Math.sin(index / 11);
			return {
				session: date,
				availableAt: closesAt,
				basis: 'raw',
				revision: FIXTURE_DATASET_VERSION,
				open: close - 0.1,
				high: close + 0.4,
				low: close - 0.4,
				close,
				volume: null,
				adjustedClose: null
			};
		})
	};
}

export async function loadAnalysisFixture(
	market: Market,
	requestedSession?: string
): Promise<AnalysisFixtureInput> {
	const calendar = fixtureCalendar(market);
	const selected = requestedSession
		? calendar.find(({ date }) => date === requestedSession)
		: calendar[FIXTURE_SIGNAL_INDEX];
	if (!selected || calendar.indexOf(selected) < 299) {
		throw new FixtureInputError(
			'Select a scheduled fixture session with at least 300 scheduled bars'
		);
	}
	const provider = market === 'JP' ? createJpFixtureProvider() : createUsFixtureProvider();
	const { items } = await provider.instruments();
	const histories: FixtureInstrumentHistory[] = items
		.filter(({ asset }) => asset === 'stock')
		.map((instrument) => ({ instrument, bars: [] }));
	let requests = 0;
	if (market === 'JP') {
		const batch = createJpFixtureProvider();
		const byInstrument = new Map(histories.map(({ instrument, bars }) => [instrument.id, bars]));
		for (const { date } of calendar) {
			const result = await collectDailyBatch(batch, date);
			requests += result.pages;
			for (const { instrument, bar } of result.items) byInstrument.get(instrument.id)?.push(bar);
		}
	} else {
		for (const history of histories) {
			history.bars = await provider.bars(
				history.instrument,
				calendar[0].date,
				calendar.at(-1)!.date
			);
			requests++;
		}
	}
	for (const [index, history] of histories.entries()) {
		const eventDay = calendar[FIXTURE_SIGNAL_INDEX].date;
		history.bars = history.bars.map((bar) => {
			if (bar.session !== eventDay || index > 1) return bar;
			return reprice(bar, bar.close * (index === 0 ? 1.21 : 0.79), (bar.volume ?? 100_000) * 2.5);
		});
	}
	return {
		version: FIXTURE_DATASET_VERSION,
		market,
		session: selected.date,
		asOf: selected.closesAt,
		calendar,
		histories,
		benchmark: benchmarkBars(histories[0].instrument, calendar),
		pagination: { requests, complete: true }
	};
}

export function normaliseFixtureHistory(history: FixtureInstrumentHistory): NormalizedBar[] {
	return normalizeV03Bars(history.instrument, history.bars);
}
