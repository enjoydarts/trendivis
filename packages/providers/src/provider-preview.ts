import { createEodhdProvider, eodhdTicker } from './eodhd.ts';
import { createJQuantsProvider, jQuantsInstrumentSymbol } from './jquants.ts';
import { isProviderSession, ProviderError } from './live-http.ts';
import { normalizeV03Bars } from './normalize-v03.ts';

type Provider = 'jquants' | 'eodhd';

export interface MarketPreviewRequest {
	provider: Provider;
	symbol: string;
	from: string;
	to: string;
	maxCalls: number;
}

export function marketPreviewRequest(
	provider: unknown,
	symbol: unknown,
	from: unknown,
	to: unknown,
	maxCalls?: unknown
): MarketPreviewRequest {
	if (provider !== 'jquants' && provider !== 'eodhd') {
		throw new Error('Use --provider jquants or --provider eodhd');
	}
	if (typeof symbol !== 'string' || !symbol.trim()) {
		throw new ProviderError(provider, 'invalid_request', 'Use one valid instrument code');
	}
	if (
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to ||
		Date.parse(to) - Date.parse(from) > 30 * 86_400_000
	) {
		throw new ProviderError(provider, 'invalid_request', 'Use an ordered range of up to 31 days');
	}
	const limit =
		maxCalls === undefined
			? provider === 'jquants'
				? 5
				: 2
			: typeof maxCalls === 'string' && /^[2-5]$/.test(maxCalls)
				? Number(maxCalls)
				: maxCalls;
	if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 2 || limit > 5) {
		throw new ProviderError(provider, 'invalid_request', 'Use a request budget from 2 to 5');
	}
	return {
		provider,
		symbol: provider === 'jquants' ? jQuantsInstrumentSymbol(symbol) : eodhdTicker(symbol),
		from,
		to,
		maxCalls: limit
	};
}

export async function fetchMarketHistory(
	request: MarketPreviewRequest,
	apiKey: string,
	fetchImpl: typeof fetch = globalThis.fetch,
	now: () => Date = () => new Date()
) {
	const { provider, symbol, from, to, maxCalls } = marketPreviewRequest(
		request.provider,
		request.symbol,
		request.from,
		request.to,
		request.maxCalls
	);
	let requests = 0;
	const countedFetch: typeof fetch = (input, init) => {
		requests++;
		return fetchImpl(input, init);
	};
	const config = { apiKey, maxCalls, fetch: countedFetch, now };
	const source =
		provider === 'jquants'
			? { kind: 'jquants' as const, client: createJQuantsProvider(config) }
			: { kind: 'eodhd' as const, client: createEodhdProvider({ ...config, symbols: [symbol] }) };
	const instrument =
		source.kind === 'jquants'
			? await source.client.instrument(symbol, from)
			: (await source.client.instruments()).items.find((candidate) => candidate.symbol === symbol);
	if (!instrument) {
		throw new ProviderError(
			provider,
			'invalid_response',
			'Instrument was not found in the provider listing'
		);
	}
	const bars = await source.client.bars(instrument, from, to);
	return { instrument, bars, requests };
}

export async function previewMarketHistory(
	request: MarketPreviewRequest,
	apiKey: string,
	fetchImpl: typeof fetch = globalThis.fetch
) {
	const {
		instrument,
		bars: rawBars,
		requests
	} = await fetchMarketHistory(request, apiKey, fetchImpl);
	const bars = normalizeV03Bars(instrument, rawBars);
	const lastObservedAt = bars.reduce<string | null>(
		(latest, bar) =>
			latest === null || Date.parse(bar.available_at) > Date.parse(latest)
				? bar.available_at
				: latest,
		null
	);
	return {
		provider: request.provider,
		symbol: instrument.symbol,
		currency: instrument.currency,
		requests,
		bars: bars.length,
		firstSession: bars[0]?.session ?? null,
		lastSession: bars.at(-1)?.session ?? null,
		lastObservedAt,
		rawVolumeBars: bars.filter(({ volume_raw }) => volume_raw != null).length
	};
}
