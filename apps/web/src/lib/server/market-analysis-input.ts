import type { Bar, Instrument, NormalizedBar, Session } from '@trendivis/contracts';
import { V03_ANALYSIS_CONFIG } from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	isProviderSession,
	normalizeJapaneseSplitHistory,
	normalizeV03Bars,
	validateNormalizedBars
} from '@trendivis/providers';
import type { MarketImportStore } from './market-import-store.ts';
import type {
	MarketSplitAnalysisCoverage,
	MarketSplitAnalysisWindow,
	MarketSplitStore
} from './market-split-store.ts';
import { utcInstant } from './v03/private-research-report.ts';

export const requiredSessions = V03_ANALYSIS_CONFIG.warmup_bars + 1;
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

interface PreparedSplitCoverage {
	window: MarketSplitAnalysisWindow;
	observation: MarketSplitAnalysisCoverage | null;
}

type PreparedMarketAnalysisInput = {
	preparation: MarketAnalysisPreparation;
	splitCoverage?: PreparedSplitCoverage;
} & (
	| { input: MarketAnalysisInput; instrument: Instrument }
	| { input?: undefined; instrument?: undefined }
);

export function observationOpens(
	instrument: Pick<Instrument, 'market' | 'asset'>,
	session: Session
): string {
	// Publish buffers start at the actual exchange close, including shortened sessions.
	// EODHD notes that some index feeds update as late as the next morning.
	const delay = instrument.market === 'JP' ? 1.5 : instrument.asset === 'index' ? 18 : 3;
	return new Date(Date.parse(session.closesAt) + delay * hour).toISOString();
}

export function supportsEodhdEquity(instrument: Instrument): boolean {
	return (
		instrument.market === 'US' &&
		instrument.provider === 'eodhd' &&
		instrument.currency === 'USD' &&
		instrument.timezone === 'America/New_York' &&
		instrument.id === `eodhd:US:${instrument.symbol}` &&
		(instrument.asset === 'stock' || instrument.asset === 'etf')
	);
}

function verifiedUsSplit(
	instrument: Instrument,
	{ window, observation }: PreparedSplitCoverage,
	asOf: string
): (MarketSplitAnalysisCoverage & { confirmedAt: string }) | null {
	if (
		!observation?.confirmedAt ||
		observation.instrumentId !== instrument.id ||
		!isProviderSession(observation.from) ||
		!isProviderSession(observation.to) ||
		observation.from > window.from ||
		observation.to < window.to ||
		observation.requests !== 1 ||
		!/^[a-f0-9]{64}$/.test(observation.revision) ||
		!Number.isSafeInteger(observation.observationOrder) ||
		observation.observationOrder < 1
	)
		return null;
	const bound = utcInstant(window.notBefore);
	const observed = utcInstant(observation.observedAt);
	const confirmed = utcInstant(observation.confirmedAt);
	const cutoff = utcInstant(asOf);
	if (
		!bound ||
		!observed ||
		!confirmed ||
		!cutoff ||
		observed < bound ||
		confirmed < observed ||
		confirmed > cutoff
	)
		return null;
	return { ...observation, confirmedAt: observation.confirmedAt };
}

function confirmedUsHistoryAt(
	instrument: Instrument,
	bars: readonly Bar[],
	schedule: readonly Session[],
	lastObservedAt: string,
	asOf: string
): string | null {
	const cutoff = utcInstant(asOf);
	let latest = utcInstant(lastObservedAt);
	let availableAt = lastObservedAt;
	if (!latest || !cutoff || latest > cutoff || bars.length !== schedule.length) return null;
	for (const [index, bar] of bars.entries()) {
		const session = schedule[index];
		const observed = utcInstant(bar.availableAt);
		const notBefore = utcInstant(observationOpens(instrument, session));
		if (
			bar.basis !== 'raw' ||
			bar.session !== session.date ||
			!observed ||
			!notBefore ||
			observed < notBefore ||
			observed > cutoff ||
			(instrument.asset === 'index' && bar.volume !== null) ||
			[bar.open, bar.high, bar.low, bar.close].some(
				(price) => !Number.isFinite(price) || price <= 0
			) ||
			bar.high < Math.max(bar.open, bar.close) ||
			bar.low > Math.min(bar.open, bar.close)
		)
			return null;
		if (observed > latest) {
			latest = observed;
			availableAt = bar.availableAt;
		}
	}
	return availableAt;
}

function normalizeUsSplitHistory(
	instrument: Instrument,
	bars: readonly Bar[],
	schedule: readonly Session[],
	proof: MarketSplitAnalysisCoverage & { confirmedAt: string },
	confirmed: string
): NormalizedBar[] | null {
	const sessions = new Set(schedule.map(({ date }) => date));
	const factors = new Map<string, number>();
	let previous = '';
	for (const { session, priceFactor } of proof.events) {
		if (
			!isProviderSession(session) ||
			session <= previous ||
			session < proof.from ||
			session > proof.to ||
			!Number.isFinite(priceFactor) ||
			priceFactor <= 0
		)
			return null;
		previous = session;
		if (session < schedule[0].date || session > schedule[schedule.length - 1].date) continue;
		if (!sessions.has(session)) return null;
		factors.set(session, priceFactor);
	}
	try {
		const result = normalizeV03Bars(
			instrument,
			bars.map((bar) => ({ ...bar, volume: null }))
		);
		let cumulativeFactor = 1;
		for (let index = bars.length - 1; index >= 0; index--) {
			const bar = bars[index];
			const row = result[index];
			const available = utcInstant(row.available_at);
			const open = bar.open * cumulativeFactor;
			const high = bar.high * cumulativeFactor;
			const low = bar.low * cumulativeFactor;
			const close = bar.close * cumulativeFactor;
			if ([open, high, low, close].some((value) => !Number.isFinite(value) || value <= 0))
				return null;
			result[index] = {
				...row,
				adjustment_policy: 'split_adjusted',
				available_at: available && available > confirmed ? row.available_at : proof.confirmedAt,
				revision: `eodhd-split-v1:${proof.revision}:${proof.observationOrder}:${cumulativeFactor}:${row.revision}`,
				open,
				high,
				low,
				close,
				quality_flags: [
					...row.quality_flags,
					'verified_price_adjustment',
					'unverified_volume_basis'
				]
			};
			// The prices reported for a split's own session are already in the new share units.
			if (index > 0) {
				cumulativeFactor *= factors.get(bar.session) ?? 1;
				if (!Number.isFinite(cumulativeFactor) || cumulativeFactor <= 0) return null;
			}
		}
		validateNormalizedBars(result);
		return result;
	} catch {
		return null;
	}
}

export async function prepareMarketAnalysisInput(
	store: Pick<MarketImportStore, 'historyAt'>,
	instrument: Instrument,
	session: string,
	asOf: string,
	splitStore?: Pick<MarketSplitStore, 'analysisCoverage'>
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
	const windows = schedule.map((item) => ({
		session: item.date,
		notBefore: observationOpens(instrument, item)
	}));
	const splitWindow = supportsEodhdEquity(instrument)
		? { from: schedule[0].date, to: latest.date, notBefore: observationOpens(instrument, latest) }
		: null;
	const [history, splitObservation] = await Promise.all([
		store.historyAt(instrument.id, windows, new Date(asOf).toISOString()),
		splitWindow ? splitStore?.analysisCoverage(instrument.id, splitWindow, asOf) : null
	]);
	const splitCoverage = splitWindow
		? { window: splitWindow, observation: splitObservation ?? null }
		: undefined;
	const coverage = splitCoverage ? { splitCoverage } : {};
	if (!history || history.totalSessions < requiredSessions) {
		return {
			preparation: preparation('confirmed_history_short', history?.totalSessions ?? 0),
			...coverage
		};
	}
	if (history.limited) {
		return { preparation: preparation('history_read_limit', history.totalSessions), ...coverage };
	}
	const currentInstrument = history.instrument;
	let observedAt = history.lastObservedAt;
	const wireCalendar = schedule.map(({ date, closesAt }) => ({ date, closes_at: closesAt }));
	if (instrument.market === 'US') {
		const sameSeries =
			currentInstrument.id === instrument.id &&
			currentInstrument.market === instrument.market &&
			currentInstrument.provider === instrument.provider &&
			currentInstrument.currency === instrument.currency &&
			currentInstrument.asset === instrument.asset &&
			currentInstrument.timezone === instrument.timezone &&
			currentInstrument.symbol === instrument.symbol;
		const confirmedPriceTime = sameSeries
			? confirmedUsHistoryAt(currentInstrument, history.bars, schedule, observedAt, asOf)
			: null;
		if (!confirmedPriceTime)
			return { preparation: preparation('adjustment_unverified', requiredSessions), ...coverage };
		observedAt = confirmedPriceTime;
	}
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
	let bars: NormalizedBar[] | null;
	if (splitCoverage) {
		const proof = verifiedUsSplit(currentInstrument, splitCoverage, asOf);
		const sourceTime = utcInstant(observedAt);
		const confirmed = utcInstant(proof?.confirmedAt);
		if (!proof || !sourceTime || !confirmed)
			return { preparation: preparation('adjustment_unverified', requiredSessions), ...coverage };
		bars = normalizeUsSplitHistory(currentInstrument, history.bars, schedule, proof, confirmed);
		if (confirmed > sourceTime) observedAt = proof.confirmedAt;
	} else {
		bars = normalizeJapaneseSplitHistory(currentInstrument, history.bars);
	}
	if (!bars)
		return { preparation: preparation('adjustment_unverified', requiredSessions), ...coverage };
	return {
		preparation: preparation('bars_ready', requiredSessions),
		...coverage,
		instrument: currentInstrument,
		input: {
			as_of: observedAt,
			calendar: wireCalendar,
			instruments: [{ id: currentInstrument.id, bars }]
		}
	};
}
