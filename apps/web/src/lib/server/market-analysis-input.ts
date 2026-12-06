import type { Instrument, NormalizedBar, Session } from '@trendivis/contracts';
import { V03_ANALYSIS_CONFIG } from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	normalizeJapaneseSplitHistory,
	normalizeV03Bars
} from '@trendivis/providers';
import type { MarketImportStore } from './market-import-store.ts';

const requiredSessions = V03_ANALYSIS_CONFIG.warmup_bars + 1;
const hour = 3_600_000;

type PreparationState =
	| 'calendar_unavailable'
	| 'session_closed'
	| 'waiting_for_close'
	| 'calendar_history_short'
	| 'confirmed_history_short'
	| 'history_read_limit'
	| 'adjustment_unverified'
	| 'bars_ready'
	| 'benchmark_ready';

export interface MarketAnalysisPreparation {
	state: PreparationState;
	session: string;
	requiredSessions: number;
	confirmedSessions: number;
}

export interface MarketAnalysisInput {
	as_of: string;
	calendar: { date: string; closes_at: string }[];
	instruments: { id: string; bars: NormalizedBar[] }[];
	benchmark_bars?: NormalizedBar[];
}

type PreparedMarketAnalysisInput = { preparation: MarketAnalysisPreparation } & (
	| { input: MarketAnalysisInput; instrument: Instrument }
	| { input?: undefined; instrument?: undefined }
);

function observationOpens(instrument: Instrument, session: Session): string {
	// Publish buffers start at the actual exchange close, including shortened sessions.
	// EODHD notes that some index feeds update as late as the next morning.
	const delay = instrument.market === 'JP' ? 1.5 : instrument.asset === 'index' ? 18 : 3;
	return new Date(Date.parse(session.closesAt) + delay * hour).toISOString();
}

export async function prepareMarketAnalysisInput(
	store: Pick<MarketImportStore, 'historyAt'>,
	instrument: Instrument,
	session: string,
	asOf: string
): Promise<PreparedMarketAnalysisInput> {
	function preparation(state: PreparationState, confirmedSessions = 0) {
		return { state, session, requiredSessions, confirmedSessions };
	}
	const { from } = exchangeCalendarCoverage(instrument.market);
	const calendar = exchangeSessions(instrument.market, from, session);
	if (!calendar) return { preparation: preparation('calendar_unavailable') };
	const latest = calendar.at(-1);
	if (latest?.date !== session) return { preparation: preparation('session_closed') };
	if (!(Date.parse(observationOpens(instrument, latest)) <= Date.parse(asOf))) {
		return { preparation: preparation('waiting_for_close') };
	}
	if (calendar.length < requiredSessions) {
		return { preparation: preparation('calendar_history_short') };
	}
	const schedule = calendar.slice(-requiredSessions);
	const history = await store.historyAt(
		instrument.id,
		schedule.map((item) => ({ session: item.date, notBefore: observationOpens(instrument, item) })),
		new Date(asOf).toISOString()
	);
	if (!history || history.totalSessions < requiredSessions) {
		return { preparation: preparation('confirmed_history_short', history?.totalSessions ?? 0) };
	}
	if (history.limited) {
		return { preparation: preparation('history_read_limit', history.totalSessions) };
	}
	const currentInstrument = history.instrument;
	const observedAt = history.lastObservedAt;
	const wireCalendar = schedule.map(({ date, closesAt }) => ({ date, closes_at: closesAt }));
	if (currentInstrument.asset === 'index') {
		return {
			preparation: preparation('benchmark_ready', requiredSessions),
			instrument: currentInstrument,
			input: {
				as_of: observedAt,
				calendar: wireCalendar,
				instruments: [],
				benchmark_bars: normalizeV03Bars(currentInstrument, history.bars)
			}
		};
	}
	const bars = normalizeJapaneseSplitHistory(currentInstrument, history.bars);
	if (!bars) return { preparation: preparation('adjustment_unverified', requiredSessions) };
	return {
		preparation: preparation('bars_ready', requiredSessions),
		instrument: currentInstrument,
		input: {
			as_of: observedAt,
			calendar: wireCalendar,
			instruments: [{ id: currentInstrument.id, bars }]
		}
	};
}
