import type { InsightsMarket } from '@trendivis/contracts';
import type { MarketImportStore, MarketObservationWindow } from '../market-import-store.ts';

type Close = { readonly session: string; readonly close: number | null };
const benchmarkIds = { JP: 'jquants:TOPIX', US: 'eodhd:INDX:GSPC' } as const;
export const benchmarkNames = { JP: 'TOPIX', US: 'S&P 500' } as const;

export async function readBenchmarkCloses(
	store: MarketImportStore,
	market: InsightsMarket,
	range: { from: string; to: string },
	asOf?: { windows: MarketObservationWindow[]; cutoff: string }
): Promise<Close[]> {
	const history = asOf
		? await store.historyAt(benchmarkIds[market], asOf.windows, asOf.cutoff)
		: await store.history(benchmarkIds[market], 400, range);
	if (
		!history ||
		history.instrument.id !== benchmarkIds[market] ||
		history.instrument.asset !== 'index' ||
		history.instrument.market !== market
	)
		return [];
	return history.bars.map(({ session, close }) => ({ session, close }));
}

/** Uses the same first and last observed trading dates for both price returns. */
export function compareBenchmarkReturns(stock: readonly Close[], benchmark: readonly Close[]) {
	const closeBySession = new Map(benchmark.map(({ session, close }) => [session, close]));
	const common = stock.flatMap(({ session, close }) => {
		const benchmarkClose = closeBySession.get(session);
		return close !== null && close > 0 && benchmarkClose != null && benchmarkClose > 0
			? [{ session, close, benchmarkClose }]
			: [];
	});
	if (common.length < 2) return null;
	const first = common[0]!;
	const last = common.at(-1)!;
	const stockReturn = last.close / first.close - 1;
	const benchmarkReturn = last.benchmarkClose / first.benchmarkClose - 1;
	return {
		from: first.session,
		to: last.session,
		stockReturn,
		benchmarkReturn,
		difference: stockReturn - benchmarkReturn
	};
}
