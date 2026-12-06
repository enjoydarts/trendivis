import type { Bar, Instrument, NormalizedBar } from '@trendivis/contracts';
import { normalizeV03Bars, validateNormalizedBars } from './normalize-v03.ts';

function splitFactor(adjustment: Bar['adjustment']): number | null {
	if (!adjustment || !Number.isFinite(adjustment.factor) || adjustment.factor <= 0) return null;
	const { factor, kind } = adjustment;
	if (
		(kind === 'none' && factor === 1) ||
		(kind === 'split' && factor < 1) ||
		(kind === 'reverse_split' && factor > 1)
	) {
		return factor;
	}
	return null;
}

function utcSortKey(timestamp: string): string {
	const [time, fraction = ''] = timestamp.replace(/Z$|\+00:00$/, '').split('.');
	return `${time}.${fraction.padEnd(6, '0')}`;
}

/** Reconstruct a split-adjusted series from raw J-Quants rows selected at one cutoff. */
export function normalizeJapaneseSplitHistory(
	instrument: Instrument,
	bars: readonly Bar[]
): NormalizedBar[] | null {
	if (instrument.market !== 'JP' || instrument.provider !== 'jquants') return null;
	try {
		const normalized = normalizeV03Bars(instrument, bars);
		let cumulativeFactor = 1;
		let latestSplitObservedAt: string | undefined;
		// A split's factor converts earlier sessions to the new share units. Its own prices are
		// already in those units, so apply the accumulated factor before adding this day's factor.
		for (let index = bars.length - 1; index >= 0; index--) {
			const bar = bars[index];
			const row = normalized[index];
			const factor = splitFactor(bar.adjustment);
			if (
				factor === null ||
				bar.basis !== 'raw' ||
				(bar.volumeBasis !== undefined && bar.volumeBasis !== 'raw') ||
				row.volume_raw == null
			) {
				return null;
			}
			const volume = row.volume_raw / cumulativeFactor;
			if (row.volume_raw > 0 && volume === 0) return null;
			const observedAt =
				latestSplitObservedAt && utcSortKey(latestSplitObservedAt) > utcSortKey(row.available_at)
					? latestSplitObservedAt
					: row.available_at;
			normalized[index] = {
				...row,
				adjustment_policy: 'split_adjusted',
				available_at: observedAt,
				revision: `jquants-split-v1:${cumulativeFactor}:${row.revision}`,
				open: bar.open * cumulativeFactor,
				high: bar.high * cumulativeFactor,
				low: bar.low * cumulativeFactor,
				close: bar.close * cumulativeFactor,
				volume,
				quality_flags: [
					...row.quality_flags,
					'verified_price_adjustment',
					'split_adjusted_volume',
					'jquants_split_factor'
				]
			};
			if (factor === 1 || index === 0) continue;
			cumulativeFactor *= factor;
			if (!Number.isFinite(cumulativeFactor) || cumulativeFactor <= 0) return null;
			// Retain the latest known time of all factors contributing to the next older row.
			latestSplitObservedAt = observedAt;
		}
		validateNormalizedBars(normalized);
		return normalized;
	} catch {
		return null;
	}
}
