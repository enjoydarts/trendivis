import type { Bar, Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { MarketImportStore, type MarketImportSummary } from './market-import-store.ts';
import { MarketIndexStore, type MarketIndexBar } from './market-index-store.ts';
import { sha256 } from './v03/artifacts.ts';

const soxInstrument: Instrument = {
	id: 'eodhd:INDX:SOX',
	provider: 'eodhd',
	symbol: 'SOX.INDX',
	name: 'PHLX Semiconductor',
	market: 'US',
	mic: 'XXXX',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'index'
};

type SyncMode = 'day' | 'history';

function validOhlc(
	bar: MarketIndexBar
): bar is MarketIndexBar & { open: number; high: number; low: number } {
	const { open, high, low, close } = bar;
	if (open === null || high === null || low === null) return false;
	if (![open, high, low, close].every(Number.isFinite)) return false;
	if ([open, high, low, close].some((value) => value <= 0)) return false;
	return high >= low && high >= Math.max(open, close) && low <= Math.min(open, close);
}

async function digest(value: string): Promise<string> {
	return sha256(new TextEncoder().encode(value));
}

function monthSequence(from: string, to: string): string[] {
	const start = new Date(`${from.slice(0, 7)}-01T00:00:00.000Z`);
	const end = new Date(`${to.slice(0, 7)}-01T00:00:00.000Z`);
	const months: string[] = [];
	while (start <= end) {
		months.push(start.toISOString().slice(0, 7));
		start.setUTCMonth(start.getUTCMonth() + 1);
	}
	return months;
}

async function importBars(
	rows: readonly MarketIndexBar[],
	through: string,
	mode: SyncMode,
	store: MarketImportStore
): Promise<MarketImportSummary | null> {
	const bars: Bar[] = [];
	for (const row of rows) {
		if (row.code !== 'SOX' || !isProviderSession(row.session) || row.session > through) continue;
		// Bar requires numeric OHLC. Keep the native import faithful by omitting incomplete
		// source observations rather than filling a missing field with a derived value.
		if (!validOhlc(row) || !Number.isFinite(Date.parse(row.availableAt))) continue;
		const source = JSON.stringify([
			'native-sox-archive-v1',
			row.session,
			row.open,
			row.high,
			row.low,
			row.close,
			row.availableAt
		]);
		bars.push({
			session: row.session,
			open: row.open,
			high: row.high,
			low: row.low,
			close: row.close,
			volume: null,
			adjustedClose: null,
			availableAt: row.availableAt,
			basis: 'raw',
			revision: `native-sox-archive-v1-${await digest(source)}`
		});
	}
	if (!bars.length) return null;
	bars.sort((left, right) => left.session.localeCompare(right.session));
	const from = bars[0]!.session;
	const to = bars.at(-1)!.session;
	const observedAt = bars.reduce(
		(latest, bar) => (bar.availableAt > latest ? bar.availableAt : latest),
		bars[0]!.availableAt
	);
	const sourceDigest = await digest(
		JSON.stringify(bars.map(({ session, revision }) => [session, revision]))
	);
	const id =
		mode === 'day'
			? `native-sox-index-v1-day-${through}`
			: `native-sox-index-v1-history-${through}-${from}-${to}-${sourceDigest}`;
	const summary = await store.save(
		{
			instrument: soxInstrument,
			bars,
			from,
			to,
			requests: 0,
			observedAt
		},
		{ id }
	);
	for (const month of monthSequence(from, to)) await store.compactMonth(soxInstrument.id, month);
	return summary;
}

/** Projects already archived EODHD SOX captures into the native market-history store. */
export async function syncNativeSoxIndex(
	env: { DB: D1Database; HISTORY?: R2Bucket },
	through: string,
	mode: SyncMode
): Promise<MarketImportSummary | null> {
	if (!isProviderSession(through)) throw new Error('Invalid SOX index date');
	if (mode !== 'day' && mode !== 'history') throw new Error('Invalid SOX index sync mode');
	if (!env.HISTORY) return null;
	const source = new MarketIndexStore(env.DB, env.HISTORY);
	const rows =
		mode === 'day'
			? [await source.readBar('eodhd', 'SOX', through)].filter(
					(bar): bar is MarketIndexBar => bar !== null
				)
			: ((await source.readSeries('eodhd', 'SOX', through))?.bars ?? []);
	return importBars(rows, through, mode, new MarketImportStore(env.DB, env.HISTORY));
}
