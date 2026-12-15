import type { Bar, Instrument } from '@trendivis/contracts';
import { normalizeJapaneseSplitHistory } from '@trendivis/providers';

export interface Jp52WeekInput {
	high52Week: number | null;
	/** Raw close on the requested session, matching the market snapshot's price scale. */
	latestClose: number | null;
	/** Split-adjusted volumes for the last 30 expected sessions; missing provider values stay null. */
	recentVolumes: readonly (number | null)[];
	/** Split-adjusted closing prices for the last 30 expected sessions. */
	recentCloses: readonly (number | null)[];
}

/**
 * Calculate a 52-week high from a complete, calendar-verified daily window.
 * Missing sessions, unverified split adjustments, and stale final rows are excluded
 * rather than filled with estimates. `expectedSessions` must span the chosen window.
 */
export function buildJp52WeekInput(
	instrument: Instrument,
	bars: readonly Bar[],
	expectedSessions: readonly string[],
	session: string,
	cutoff?: string,
	calendarWindowComplete = true
): Jp52WeekInput | null {
	if (
		instrument.market !== 'JP' ||
		instrument.provider !== 'jquants' ||
		instrument.asset !== 'stock' ||
		expectedSessions.length < 30 ||
		expectedSessions.at(-1) !== session ||
		!expectedSessions.every(
			(date, index) =>
				/^\d{4}-\d{2}-\d{2}$/.test(date) && (index === 0 || date > expectedSessions[index - 1]!)
		)
	)
		return null;
	const selected = bars
		.filter((bar) => bar.session >= expectedSessions[0]! && bar.session <= session)
		.sort((a, b) => a.session.localeCompare(b.session));
	if (
		selected.some(
			(bar, index) =>
				bar.session === selected[index - 1]?.session ||
				bar.basis !== 'raw' ||
				(cutoff !== undefined && bar.availableAt > cutoff)
		)
	)
		return null;
	if (!selected.length) return null;
	const recentSessions = expectedSessions.slice(-30);
	const selectedRecent = selected.filter((bar) => bar.session >= recentSessions[0]!);
	const recentComplete =
		selectedRecent.length === 30 &&
		selectedRecent.every((bar, index) => bar.session === recentSessions[index]);
	const normalizedRecent = recentComplete
		? normalizeJapaneseSplitHistory(instrument, selectedRecent)
		: null;
	const volumes =
		normalizedRecent?.length === 30
			? normalizedRecent.map(({ volume }) => volume)
			: Array(30).fill(null);
	const recentCloses =
		normalizedRecent?.length === 30
			? normalizedRecent.map(({ close }) => close)
			: Array(30).fill(null);
	const normalized = normalizeJapaneseSplitHistory(instrument, selected);
	const completeWindow =
		calendarWindowComplete &&
		normalized?.length === expectedSessions.length &&
		normalized.every((bar, index) => bar.session === expectedSessions[index]);
	const closes = normalized?.map((bar) => bar.close) ?? [];
	const maxHigh =
		completeWindow &&
		closes.every((close): close is number => close !== null && Number.isFinite(close) && close > 0)
			? Math.max(...closes)
			: null;
	const latestClose = selected.find((bar) => bar.session === session)?.close ?? null;
	return {
		high52Week: maxHigh,
		latestClose,
		recentVolumes: volumes,
		recentCloses
	};
}

/** Computes valid 52-week inputs for a supplied batch of instruments and saved histories. */
export function buildJp52WeekInputs(
	instruments: readonly Instrument[],
	histories: ReadonlyMap<string, readonly Bar[]>,
	expectedSessions: readonly string[],
	session: string,
	cutoff?: string,
	calendarWindowComplete = true
): Map<string, Jp52WeekInput> {
	const result = new Map<string, Jp52WeekInput>();
	for (const instrument of instruments) {
		const value = buildJp52WeekInput(
			instrument,
			histories.get(instrument.id) ?? [],
			expectedSessions,
			session,
			cutoff,
			calendarWindowComplete
		);
		if (value) result.set(instrument.id, value);
	}
	return result;
}
