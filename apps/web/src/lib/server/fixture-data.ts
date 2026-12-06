import type { Bar, Instrument, Market, MarketDataProvider, Session } from '@trendivis/contracts';
import {
	collectDailyBatch,
	createJpFixtureProvider,
	createUsFixtureProvider,
	fixtureCalendar,
	FIXTURE_CUTOFF,
	FIXTURE_EVALUATION
} from '@trendivis/providers';

export interface FixtureSeries {
	instrument: Instrument;
	bars: Bar[];
}

async function providerInstruments(provider: MarketDataProvider): Promise<Instrument[]> {
	const instruments: Instrument[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await provider.instruments(cursor);
		instruments.push(...page.items);
		cursor = page.cursor;
		if (cursor && seen.has(cursor)) throw new Error('Repeated instrument cursor');
		if (cursor) seen.add(cursor);
	} while (cursor);
	return instruments;
}

export async function loadFixture(market: Market): Promise<{
	series: FixtureSeries[];
	calendar: Session[];
	pageCount: number;
	sessionCount: number;
	asOf: string;
	evaluatedAt: string;
}> {
	const calendar = fixtureCalendar(market);
	const cutoff = FIXTURE_CUTOFF[market];
	const evaluation = FIXTURE_EVALUATION[market];
	const sessions = calendar.filter((session) => session.date <= evaluation.date);
	const jpProvider = market === 'JP' ? createJpFixtureProvider() : null;
	const provider = jpProvider ?? createUsFixtureProvider();
	const instruments = await providerInstruments(provider);
	const series = instruments.map((instrument): FixtureSeries => ({ instrument, bars: [] }));
	let pageCount = 0;

	if (!jpProvider) {
		const first = sessions[0];
		if (!first) throw new Error('Empty fixture calendar');
		for (const history of series) {
			history.bars = await provider.bars(history.instrument, first.date, evaluation.date);
		}
	} else {
		const histories = new Map(series.map((history) => [history.instrument.id, history]));
		for (const session of sessions) {
			const batch = await collectDailyBatch(jpProvider, session.date);
			pageCount += batch.pages;
			for (const item of batch.items) {
				const history = histories.get(item.instrument.id);
				if (!history || item.bar.session !== session.date) {
					throw new Error('Unexpected instrument or session in JP fixture');
				}
				history.bars.push(item.bar);
			}
		}
	}

	return {
		series,
		calendar,
		pageCount,
		sessionCount: sessions.length,
		asOf: availableThrough(series, cutoff),
		evaluatedAt: availableThrough(series, evaluation)
	};
}

function availableThrough(series: FixtureSeries[], session: Session): string {
	let latest = session.closesAt;
	for (const history of series) {
		for (const bar of history.bars) {
			if (bar.session === session.date && bar.availableAt > latest) latest = bar.availableAt;
		}
	}
	return latest;
}
