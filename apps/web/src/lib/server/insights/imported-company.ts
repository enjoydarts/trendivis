import type { InsightsCompany, InsightsMarket, Instrument } from '@trendivis/contracts';
import { findStoredInstrument } from './imported-instrument-profile.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';
import { UsUniverseStore } from './us-universe-store.ts';

const usVenues: Record<string, string> = {
	XNAS: 'Nasdaq',
	XNYS: 'NYSE'
};

function exactUsCompany(instrument: Instrument, company: InsightsCompany) {
	const venue = usVenues[instrument.mic];
	return (
		instrument.provider === 'eodhd' &&
		instrument.market === 'US' &&
		instrument.asset === 'stock' &&
		instrument.id === `eodhd:US:${instrument.symbol}` &&
		venue !== undefined &&
		company.id.startsWith('us:') &&
		company.code === instrument.symbol &&
		company.venue === venue
	);
}

/**
 * Resolve only a provider identity whose metadata and price history are already
 * stored locally. Prefer the shared company catalog for recognized stocks;
 * imported ETFs and other verified instruments use their exact provider ID.
 */
export async function importedCompanyFor(
	db: D1Database,
	history: R2Bucket,
	instrumentId: string
): Promise<{ id: string; market: InsightsMarket } | null> {
	if (instrumentId.startsWith('eodhd:US:')) {
		const etf = await new UsUniverseStore(db, history).getLatestEtfByIdOrSymbol(
			instrumentId.slice('eodhd:US:'.length)
		);
		if (etf) return { id: `us:${etf.row.securityId}`, market: 'US' };
	}
	const stored = await findStoredInstrument(db, history, instrumentId);
	if (!stored) return null;
	const instrument = stored.instrument;
	const market = instrument.market;
	if (market === 'JP' || instrument.asset === 'etf') return { id: instrument.id, market };

	try {
		const catalog = await new InsightsSnapshotStore(db, history).getLatestCatalog(market);
		if (catalog?.market === market) {
			const matches = catalog.companies.filter((company) => exactUsCompany(instrument, company));
			if (matches.length === 1) return { id: matches[0].id, market };
		}
	} catch {
		// Catalog availability is optional: a verified imported instrument still
		// has a read-only detail page under its exact provider identity.
	}

	return { id: instrument.id, market };
}
