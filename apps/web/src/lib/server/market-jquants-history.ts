import type { Bar, Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import type { MarketImportStore } from './market-import-store.ts';

/** Read up to one year of archived prices within the per-query R2 artifact limit. */
export async function readStoredJpBars(
	store: MarketImportStore,
	instrumentId: string,
	from: string,
	to: string
): Promise<{ instrument: Instrument; bars: Bar[] } | null> {
	const day = 86_400_000;
	const first = Date.parse(from);
	const last = Date.parse(to);
	if (
		!/^jquants:[A-Z0-9]{4}[0-9]$/.test(instrumentId) ||
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to ||
		last - first >= 366 * day
	) {
		throw new Error('Invalid Japanese company history range');
	}
	const isoDate = (at: number) => new Date(at).toISOString().slice(0, 10);
	const bars: Bar[] = [];
	let instrument: Instrument | null = null;
	for (let start = first; start <= last; start += 16 * day) {
		const history = await store.history(instrumentId, 16, {
			from: isoDate(start),
			to: isoDate(Math.min(last, start + 15 * day))
		});
		if (history?.instrument.market !== 'JP' || history.instrument.id !== instrumentId) continue;
		instrument = history.instrument;
		bars.push(...history.bars);
	}
	return instrument && { instrument, bars };
}
