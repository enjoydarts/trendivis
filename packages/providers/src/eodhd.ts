import type { Asset, Bar, Instrument, MarketDataProvider } from '@trendivis/contracts';
import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://eodhd.com';
const provider = 'eodhd';
const symbolPattern = /^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/;
// INDX includes benchmarks from many countries, including non-US indexes in USD.
const usIndexCodes = new Set(['SOX', 'GSPC']);
type EodhdExchange = 'US' | 'INDX';

export function eodhdTicker(value: string): string {
	const ticker = value.trim().toUpperCase();
	const code = ticker.replace(/\.(US|INDX)$/, '');
	if (
		code.length > 16 ||
		!symbolPattern.test(code) ||
		(ticker.endsWith('.US') && code.endsWith('.INDX'))
	) {
		throw new ProviderError(provider, 'invalid_request', 'Use a valid EODHD ticker');
	}
	if (ticker.endsWith('.INDX')) {
		if (!usIndexCodes.has(code))
			throw new ProviderError(provider, 'invalid_request', 'Use a supported EODHD US index');
		return ticker;
	}
	return code;
}

const venues = new Map([
	['NASDAQ', 'XNAS'],
	['NYSE', 'XNYS'],
	['NYSE ARCA', 'ARCX'],
	['NYSE MKT', 'XASE'],
	['NYSE AMERICAN', 'XASE'],
	['BATS', 'BATS'],
	['CBOE BZX', 'BATS']
]);

const assetTypes = new Map<string, Asset>([
	['COMMON STOCK', 'stock'],
	['PREFERRED STOCK', 'stock'],
	['ETF', 'etf']
]);

interface EodhdConfig {
	apiKey: string;
	symbols: readonly string[];
	fetch?: typeof fetch;
	maxCalls?: number;
	now?: () => Date;
}

function rowObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function instrumentId(exchange: EodhdExchange, code: string): string {
	return `eodhd:${exchange}:${code}`;
}

function mapListings(
	payload: unknown,
	exchange: EodhdExchange,
	codes: ReadonlySet<string>
): Map<string, Instrument> {
	if (!Array.isArray(payload))
		throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD listing response');
	const isIndex = exchange === 'INDX';
	const listings = new Map<string, Instrument>();
	for (const row of payload) {
		if (!rowObject(row))
			throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD listing row');
		const { Code, Name, Exchange, Currency, Country, Type } = row;
		const venue = typeof Exchange === 'string' ? Exchange.trim().toUpperCase() : '';
		const kind = typeof Type === 'string' ? Type.trim().toUpperCase() : '';
		// XXXX is the MIC for instruments without a trading venue.
		const mic = isIndex ? 'XXXX' : venues.get(venue);
		const asset = isIndex ? (kind === 'INDEX' ? 'index' : undefined) : assetTypes.get(kind);
		const country = typeof Country === 'string' ? Country.trim().toUpperCase() : Country;
		if (
			typeof Code !== 'string' ||
			!codes.has(Code) ||
			listings.has(Code) ||
			typeof Name !== 'string' ||
			!Name.trim() ||
			Currency !== 'USD' ||
			!mic ||
			!asset ||
			(isIndex && country != null && country !== '' && country !== 'UNKNOWN' && country !== 'USA')
		) {
			throw new ProviderError(
				provider,
				'invalid_response',
				'Invalid or unsupported EODHD listing metadata'
			);
		}
		const name = Name.trim();
		listings.set(Code, {
			id: instrumentId(exchange, Code),
			provider,
			symbol: isIndex ? `${Code}.INDX` : Code,
			name,
			localizedNames: { en: name },
			market: 'US',
			mic,
			currency: Currency,
			timezone: 'America/New_York',
			asset
		});
	}
	if (listings.size !== codes.size)
		throw new ProviderError(provider, 'invalid_response', 'Incomplete EODHD listing response');
	return listings;
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

async function mapPrices(
	payload: unknown,
	symbol: string,
	isIndex: boolean,
	from: string,
	to: string,
	availableAt: string
): Promise<Bar[]> {
	if (!Array.isArray(payload))
		throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD price response');
	const sessions = new Set<string>();
	const bars = await Promise.all(
		payload.map(async (row): Promise<Bar> => {
			if (!rowObject(row))
				throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD price row');
			const { date, open, high, low, close, adjusted_close } = row;
			// Populated index volume does not count trades in the index.
			const volume = isIndex ? null : row.volume;
			if (
				!isProviderSession(date) ||
				date < from ||
				date > to ||
				sessions.has(date) ||
				!isPositiveNumber(open) ||
				!isPositiveNumber(high) ||
				!isPositiveNumber(low) ||
				!isPositiveNumber(close) ||
				high < Math.max(open, close) ||
				low > Math.min(open, close) ||
				(volume !== null &&
					(typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0)) ||
				(adjusted_close !== null && !isPositiveNumber(adjusted_close))
			) {
				throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD price row');
			}
			sessions.add(date);
			const source = new TextEncoder().encode(
				JSON.stringify([
					'eodhd-eod-v1',
					symbol,
					date,
					open,
					high,
					low,
					close,
					volume,
					adjusted_close
				])
			);
			const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', source));
			const revision = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
			return {
				session: date,
				open,
				high,
				low,
				close,
				volume,
				...(isIndex ? {} : { volumeBasis: 'split_adjusted' as const }),
				adjustedClose: adjusted_close,
				availableAt,
				basis: 'raw',
				revision: `eodhd-eod-v1-${revision}`
			};
		})
	);
	return bars.sort((left, right) => left.session.localeCompare(right.session));
}

export function createEodhdProvider(config: EodhdConfig): MarketDataProvider {
	if (!config.apiKey.trim())
		throw new ProviderError(provider, 'invalid_request', 'Missing EODHD API key');
	const symbols = config.symbols.map(eodhdTicker);
	const configured = new Map<string, { exchange: EodhdExchange; code: string }>();
	const codesByExchange = new Map<EodhdExchange, Set<string>>();
	for (const symbol of symbols) {
		const exchange = symbol.endsWith('.INDX') ? 'INDX' : 'US';
		const code = exchange === 'INDX' ? symbol.slice(0, -5) : symbol;
		configured.set(symbol, { exchange, code });
		const codes = codesByExchange.get(exchange) ?? new Set();
		codes.add(code);
		codesByExchange.set(exchange, codes);
	}
	if (!symbols.length || configured.size !== symbols.length) {
		throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD symbol list');
	}
	const request = marketDataRequest(provider, origin, config.maxCalls ?? 20, config.fetch);
	const now = config.now ?? (() => new Date());
	const cachedListings = new Map<EodhdExchange, Promise<Map<string, Instrument>>>();

	function endpoint(path: string): URL {
		const url = new URL(path, origin);
		url.searchParams.set('api_token', config.apiKey);
		url.searchParams.set('fmt', 'json');
		return url;
	}

	function getListings(exchange: EodhdExchange): Promise<Map<string, Instrument>> {
		const cached = cachedListings.get(exchange);
		if (cached) return cached;
		const codes = codesByExchange.get(exchange)!;
		const url = endpoint(`/api/exchange-symbol-list/${exchange}`);
		url.searchParams.set('symbols', [...codes].join(','));
		const listings = request(url)
			.then((payload) => mapListings(payload, exchange, codes))
			.catch((error: unknown) => {
				cachedListings.delete(exchange);
				throw error;
			});
		cachedListings.set(exchange, listings);
		return listings;
	}

	return {
		capabilities: async () => ({
			history: true,
			bulk: false,
			news: false,
			fundamentals: false,
			externalAI: false,
			publicDisplay: false,
			maxHistoryDays: 365
		}),
		async instruments(cursor) {
			if (cursor !== undefined)
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD listing cursor');
			return {
				items: await Promise.all(
					[...configured.values()].map(async ({ exchange, code }) => {
						const instrument = (await getListings(exchange)).get(code)!;
						return { ...instrument, localizedNames: { ...instrument.localizedNames } };
					})
				)
			};
		},
		async bars(instrument, from, to) {
			if (!isProviderSession(from) || !isProviderSession(to) || from > to) {
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD date range');
			}
			const { symbol } = instrument;
			const ticker = configured.get(symbol);
			if (
				!ticker ||
				instrument.provider !== provider ||
				instrument.id !== instrumentId(ticker.exchange, ticker.code)
			) {
				throw new ProviderError(provider, 'invalid_request', 'Unknown EODHD instrument');
			}
			const { exchange, code } = ticker;
			const listing = (await getListings(exchange)).get(code)!;
			if (
				instrument.market !== listing.market ||
				instrument.mic !== listing.mic ||
				instrument.currency !== listing.currency ||
				instrument.timezone !== listing.timezone ||
				instrument.asset !== listing.asset
			) {
				throw new ProviderError(
					provider,
					'invalid_request',
					'Mismatched EODHD instrument metadata'
				);
			}
			const url = endpoint(`/api/eod/${encodeURIComponent(code)}.${exchange}`);
			url.searchParams.set('period', 'd');
			url.searchParams.set('from', from);
			url.searchParams.set('to', to);
			const payload = await request(url);
			const observed = now();
			if (!Number.isFinite(observed.getTime())) {
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD observation clock');
			}
			return mapPrices(payload, symbol, exchange === 'INDX', from, to, observed.toISOString());
		},
		estimateCalls(operation, count) {
			if (operation === 'instruments') return codesByExchange.size;
			// A cold history call may need to verify a listing in each requested namespace.
			if (operation === 'bars' && count > 0) return count + Math.min(count, codesByExchange.size);
			return 0;
		}
	};
}
