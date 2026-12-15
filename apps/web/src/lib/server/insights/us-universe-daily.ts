import { ProviderError } from '@trendivis/providers';

type Price = {
	session: string;
	close: number;
	volume: number;
	adjustedClose?: number | null;
	open?: number;
	high?: number;
	low?: number;
};
type Split = { session: string; priceFactor: number };

type CaptureInput = {
	from: string;
	session: string;
	tradingDates: ReadonlySet<string>;
	previous: { bars: Price[]; splits: Split[] } | null;
	loadPrices: (from: string, to: string) => Promise<Price[]>;
	loadSplits: (from: string, to: string) => Promise<Split[]>;
};

function quoteNotFound(error: unknown) {
	return error instanceof ProviderError && error.status === 404;
}

/** Check the same provider response for changes in its raw-to-adjusted price basis. */
function basisChanged(left: Price, right: Price) {
	if (
		!left.adjustedClose ||
		!right.adjustedClose ||
		!Number.isFinite(left.adjustedClose) ||
		!Number.isFinite(right.adjustedClose) ||
		left.adjustedClose <= 0 ||
		right.adjustedClose <= 0
	)
		return true;
	const leftFactor = left.adjustedClose / left.close;
	const rightFactor = right.adjustedClose / right.close;
	// The adjustment is reported at limited decimal precision. Small rounding changes
	// in otherwise unchanged ratios are especially common in low-priced securities.
	const tolerance =
		0.000_05 / left.close + 0.000_05 / right.close + 1e-7 * Math.max(leftFactor, rightFactor);
	return Math.abs(leftFactor - rightFactor) > tolerance;
}

/** Keep yearly raw prices and verified split events, fetching new quotes with one price request. */
export async function captureUsUniverseSymbol({
	from,
	session,
	tradingDates,
	previous,
	loadPrices,
	loadSplits
}: CaptureInput): Promise<{ bars: Price[]; splits: Split[] }> {
	const eligible = (date: string) => date >= from && date <= session && tradingDates.has(date);
	const cached = (previous?.bars.filter(({ session: date }) => eligible(date)) ?? []).sort((a, b) =>
		a.session.localeCompare(b.session)
	);
	const anchor = cached.filter(({ session: date }) => date < session).at(-1);
	if (!anchor) {
		const [quotes, splits] = await Promise.allSettled([
			loadPrices(from, session),
			loadSplits(from, session)
		]);
		if (quotes.status === 'rejected') {
			if (!quoteNotFound(quotes.reason)) throw quotes.reason;
			return { bars: [], splits: [] };
		}
		if (splits.status === 'rejected') throw splits.reason;
		return {
			bars: quotes.value
				.filter(({ session: date }) => eligible(date))
				.sort((a, b) => a.session.localeCompare(b.session)),
			splits: splits.value.filter(({ session: date }) => eligible(date))
		};
	}

	const quotes = await loadPrices(anchor.session, session).catch((error: unknown) => {
		if (!quoteNotFound(error)) throw error;
		return [];
	});
	const newQuotes = quotes
		.filter(({ session: date }) => eligible(date))
		.sort((a, b) => a.session.localeCompare(b.session));
	const hasNewQuotes = newQuotes.some(({ session: date }) => date > anchor.session);
	const verifySplits =
		hasNewQuotes &&
		(newQuotes[0]?.session !== anchor.session ||
			newQuotes.slice(1).some((quote, index) => basisChanged(newQuotes[index]!, quote)));
	let splits = previous?.splits.filter(({ session: date }) => eligible(date)) ?? [];
	if (verifySplits) {
		const newSplits = await loadSplits(anchor.session, session);
		splits = [
			...splits.filter(({ session: date }) => date < anchor.session),
			...newSplits.filter(({ session: date }) => eligible(date))
		];
	}
	const bars = new Map(cached.map((price) => [price.session, price]));
	for (const price of newQuotes) bars.set(price.session, price);
	return { bars: [...bars.values()].sort((a, b) => a.session.localeCompare(b.session)), splits };
}
