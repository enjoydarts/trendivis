import type { Bar, SignalEvent } from '@trendivis/contracts';
import {
	finalizeV03HistoricalMarket,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG,
	type V03MarketChunk
} from '@trendivis/core';
import { normaliseFixtureHistory, type AnalysisFixtureInput } from './fixture.ts';
import type { FeatureHistory } from './workspace.ts';

const version = 'synthetic-fixture-lifecycle-v1';

export interface HistoricalFixtureUniverseSummary {
	version: string;
	sessions: number;
	listedInstruments: number;
	delistedInstruments: number;
	minimumMembers: number;
	maximumMembers: number;
}

export function historicalFixtureUniverse(fixture: AnalysisFixtureInput, endSession: string) {
	const members = fixture.histories.map(({ instrument }, index) => {
		// The synthetic fixture's price shock is session 320. The first stock remains tradable
		// for its next-open entry. A different stock leaves before the shock. The final fixture
		// stock has a pre-existing history gap, so keep it listed to preserve that separate case.
		const delistedAt =
			index === 0
				? fixture.calendar[322]?.date
				: fixture.histories.length >= 3 && index === fixture.histories.length - 2
					? fixture.calendar[319]?.date
					: undefined;
		return { instrumentId: instrument.id, delistedAt };
	});
	return {
		version,
		firstDecision: fixture.calendar[V03_ANALYSIS_CONFIG.warmup_bars - 1]?.date,
		lastDecision: fixture.session,
		endSession,
		members
	};
}

export function replayHistoricalFixture(
	fixture: AnalysisFixtureInput,
	features: FeatureHistory,
	universe: ReturnType<typeof historicalFixtureUniverse>
) {
	const histories = new Map(fixture.histories.map((history) => [history.instrument.id, history]));
	const members = universe.members.map(({ instrumentId, delistedAt }) => {
		const history = histories.get(instrumentId)!;
		const bars = delistedAt
			? history.bars.filter(({ session }) => session < delistedAt)
			: history.bars;
		const snapshots = features[instrumentId] ?? [];
		return {
			instrumentId,
			delistedAt,
			bars,
			input: {
				instrument_id: instrumentId,
				bars: normaliseFixtureHistory({ instrument: history.instrument, bars }),
				snapshots
			}
		};
	});
	const sessions = fixture.calendar.map(({ date }) => date);
	const start = V03_ANALYSIS_CONFIG.warmup_bars - 1;
	const counts: number[] = [];
	const listed = new Set<string>();
	const events = new Map<string, SignalEvent>();
	let previous: V03MarketChunk | undefined;
	// Prepare the previous trading session at its own close, including for the first decision.
	for (const [index, { date, closesAt }] of fixture.calendar.entries()) {
		if (index < start - 1) continue;
		if (date > universe.lastDecision || date > universe.endSession) break;
		const known = members.filter(({ delistedAt }) => !delistedAt || date < delistedAt);
		// The core uses exact retained bars/snapshots only when their original availability is
		// on or before this close. It leaves an unavailable prefix missing rather than rebuilding it.
		const current = prepareV03MarketChunk({
			market: fixture.market,
			session: date,
			asOf: closesAt,
			sessions,
			instruments: known.map(({ input }) => input)
		});
		if (index >= start) {
			counts.push(known.length);
			for (const { instrumentId } of known) listed.add(instrumentId);
			for (const event of finalizeV03HistoricalMarket(current, previous).events) {
				if (!events.has(event.event_id)) events.set(event.event_id, event);
			}
		}
		previous = current;
	}

	const summary: HistoricalFixtureUniverseSummary = {
		version: universe.version,
		sessions: counts.length,
		listedInstruments: listed.size,
		delistedInstruments: members.filter(
			({ delistedAt }) => delistedAt && delistedAt <= universe.endSession
		).length,
		minimumMembers: counts.length ? Math.min(...counts) : 0,
		maximumMembers: counts.length ? Math.max(...counts) : 0
	};
	const outcomeHistory = new Map<string, { bars: readonly Bar[]; delistedAt?: string }>(
		members.map(({ instrumentId, bars, delistedAt }) => [
			instrumentId,
			{ bars, delistedAt: delistedAt && delistedAt <= universe.endSession ? delistedAt : undefined }
		])
	);
	return { events: [...events.values()], summary, outcomeHistory };
}
