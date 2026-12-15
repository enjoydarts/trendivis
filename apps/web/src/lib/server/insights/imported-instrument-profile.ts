import type { InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import { instrumentName } from '@trendivis/providers/names';
import { MarketImportStore } from '../market-import-store.ts';
import { UsUniverseStore } from './us-universe-store.ts';

export async function findStoredInstrument(db: D1Database, bucket: R2Bucket, id: string) {
	const jquants = /^jquants:[A-Z0-9]{4}[0-9]$/.test(id);
	if (!jquants && !/^eodhd:US:[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/.test(id)) return null;
	const provider = jquants ? 'jquants' : 'eodhd';
	const market = jquants ? 'JP' : 'US';
	const stored = await new MarketImportStore(db, bucket).history(id, 2);
	if (!stored?.bars.length) return null;
	const { instrument } = stored;
	if (
		instrument.id !== id ||
		id !== (jquants ? `jquants:${instrument.symbol}` : `eodhd:US:${instrument.symbol}`) ||
		instrument.market !== market ||
		instrument.provider !== provider ||
		(instrument.asset !== 'stock' && instrument.asset !== 'etf')
	)
		return null;
	return stored;
}

/** Create a read-only detail from the saved instrument and prices when it has no company profile. */
export async function importedInstrumentProfile(
	db: D1Database,
	bucket: R2Bucket,
	market: InsightsMarket,
	id: string,
	locale: 'ja' | 'en'
) {
	if (market === 'US' && (id.startsWith('us:') || id.startsWith('eodhd:US:'))) {
		const etf = await new UsUniverseStore(db, bucket).getLatestEtfByIdOrSymbol(
			id.startsWith('us:') ? id : id.slice('eodhd:US:'.length)
		);
		const latest = etf?.row.bars.at(-1);
		if (etf && latest?.close != null) {
			const { row, cutoff } = etf;
			const mic = row.etfVenue ?? row.venue;
			return {
				snapshot: detailSnapshot({
					id: `us:${row.securityId}`,
					code: row.symbol,
					name: row.name,
					venue: mic,
					market,
					session: latest.date,
					cutoff,
					close: latest.close,
					chart: row.bars
				}),
				basis: 'raw' as const,
				asset: 'etf' as const,
				currency: 'USD',
				mic
			};
		}
	}
	const stored = await findStoredInstrument(db, bucket, id);
	const latest = stored?.bars.at(-1);
	if (!stored || stored.instrument.market !== market || !latest) return null;
	if (latest.basis !== 'raw' && latest.basis !== 'split_adjusted') return null;
	const { instrument } = stored;
	const bars = stored.bars.filter(({ basis }) => basis === latest.basis);
	return {
		snapshot: detailSnapshot({
			id,
			code: instrument.symbol,
			name: instrumentName(instrument, locale),
			venue: instrument.mic,
			market,
			session: latest.session,
			cutoff: stored.lastObservedAt,
			close: latest.close,
			chart: bars.map(({ session, close }) => ({ date: session, close }))
		}),
		basis: latest.basis,
		asset: instrument.asset,
		currency: instrument.currency,
		mic: instrument.mic
	};
}

function detailSnapshot({
	id,
	market,
	session,
	cutoff,
	code,
	name,
	venue,
	close,
	chart
}: {
	id: string;
	market: InsightsMarket;
	session: string;
	cutoff: string;
	code: string;
	name: string;
	venue: string;
	close: number;
	chart: { date: string; close: number | null }[];
}): InsightsSnapshot {
	return {
		id: `stored:${id}`,
		market,
		scope: 'imported',
		session,
		timeZone: market === 'JP' ? 'Asia/Tokyo' : 'America/New_York',
		cutoff,
		fx: null,
		benchmark: null,
		companies: [
			{
				id,
				code,
				name,
				venue,
				sector: null,
				sectorName: null,
				close,
				previousAdjustedClose: null,
				dividendPerShare: null,
				revenue: null,
				previousRevenue: null,
				operatingProfit: null,
				previousOperatingProfit: null,
				equityRatio: null,
				peerEquity: null,
				per: null,
				peerPer: null,
				average25: null,
				priorAverage25: null,
				chart
			}
		]
	};
}
