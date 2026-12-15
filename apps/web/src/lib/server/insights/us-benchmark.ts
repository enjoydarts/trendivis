import type { InsightsSnapshot } from '@trendivis/contracts';
import {
	exchangeSessions,
	isProviderSession,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import type { MarketImportStore } from '../market-import-store.ts';

export type UsBenchmark = NonNullable<InsightsSnapshot['benchmark']>;
export const usBenchmarkName = 'S&P 500';
export const usBenchmarkSymbol = 'GSPC.INDX';
const benchmarkInstrumentId = 'eodhd:INDX:GSPC';

function previousUsSession(session: string, calendarYears?: ExchangeCalendarYears) {
	if (!isProviderSession(session)) return null;
	const start = new Date(Date.parse(`${session}T00:00:00Z`) - 14 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const sessions = exchangeSessions('US', start, session, calendarYears);
	if (!sessions?.length || sessions.at(-1)?.date !== session || sessions.length < 2) return null;
	return sessions.at(-2)!.date;
}

export function usBenchmarkFromCloses(
	session: string,
	currentClose: number | null | undefined,
	previousClose: number | null | undefined,
	calendarYears?: ExchangeCalendarYears
): UsBenchmark {
	const previous = previousUsSession(session, calendarYears);
	if (
		!previous ||
		typeof currentClose !== 'number' ||
		!Number.isFinite(currentClose) ||
		currentClose <= 0 ||
		typeof previousClose !== 'number' ||
		!Number.isFinite(previousClose) ||
		previousClose <= 0
	)
		return { name: usBenchmarkName, change: null };
	return { name: usBenchmarkName, change: currentClose / previousClose - 1 };
}

/** Reads saved EODHD index captures only; exact session gaps produce an explicit null. */
export async function readUsBenchmark(
	store: MarketImportStore,
	session: string,
	calendarYears?: ExchangeCalendarYears
): Promise<{ benchmark: UsBenchmark; observedAt: string | null }> {
	const unavailable = { benchmark: { name: usBenchmarkName, change: null }, observedAt: null };
	const previous = previousUsSession(session, calendarYears);
	if (!previous) return unavailable;
	try {
		const history = await store.history(benchmarkInstrumentId, 10, { from: previous, to: session });
		if (
			!history ||
			history.instrument.id !== benchmarkInstrumentId ||
			history.instrument.provider !== 'eodhd' ||
			history.instrument.market !== 'US' ||
			history.instrument.asset !== 'index'
		)
			return unavailable;
		const closes = new Map(history.bars.map(({ session: date, close }) => [date, close]));
		const benchmark = usBenchmarkFromCloses(
			session,
			closes.get(session),
			closes.get(previous),
			calendarYears
		);
		return benchmark.change === null
			? unavailable
			: { benchmark, observedAt: history.lastObservedAt };
	} catch {
		return unavailable;
	}
}
