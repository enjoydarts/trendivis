import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://eodhd.com';
const provider = 'eodhd';
const codePattern = /^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/;

export interface EodhdUsListing {
	symbol: string;
	name: string;
	venue: 'NYSE' | 'Nasdaq' | 'NYSE Arca' | 'NYSE American' | 'Cboe BZX';
	asset: 'stock' | 'etf';
	identity: string;
}

export interface EodhdInsightsOptions {
	/** Include listed US ETFs in the roster used by the exchange-wide price and split batches. */
	includeEtfs?: boolean;
}

export interface EodhdInsightClient {
	listings(): Promise<EodhdUsListing[]>;
	liveUs(): Promise<EodhdUsLiveQuote[]>;
	liveUsdJpy(): Promise<{ rate: number; quoteTimestamp: number }>;
	prices(
		session: string
	): Promise<
		Map<string, { close: number; volume: number; open?: number; high?: number; low?: number }>
	>;
	splits(session: string): Promise<Map<string, number>>;
	usdJpy(session: string): Promise<number | null>;
	history(
		symbol: string,
		from: string,
		to: string
	): Promise<
		{
			session: string;
			close: number;
			adjustedClose: number | null;
			volume: number;
			open?: number;
			high?: number;
			low?: number;
		}[]
	>;
	splitHistory(
		symbol: string,
		from: string,
		to: string
	): Promise<{ session: string; priceFactor: number }[]>;
	usage(): Promise<{ dailyLimit: number; calls: number; date: string; extraLimit: number } | null>;
}

export interface EodhdUsLiveQuote {
	symbol: string;
	/** Provider quote timestamp, converted from Unix seconds to UTC milliseconds. */
	timestamp: number;
	close: number;
	previousClose: number | null;
	volume: number | null;
}

function rowObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponse(message: string): never {
	throw new ProviderError(provider, 'invalid_response', message);
}

function checkedRange(symbol: string, from: string, to: string): string {
	const ticker = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
	if (
		!ticker ||
		ticker.length > 16 ||
		!codePattern.test(ticker) ||
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to
	)
		throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD symbol or date range');
	return `${ticker}.US`;
}

function parseHistory(payload: unknown, from: string, to: string) {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD historical price response');
	const seen = new Set<string>();
	const rows: {
		session: string;
		close: number;
		adjustedClose: number | null;
		volume: number;
		open?: number;
		high?: number;
		low?: number;
	}[] = [];
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD historical price row');
		const { date, close, adjusted_close: rawAdjustedClose, volume } = value;
		const { open, high, low } = value;
		if (!isProviderSession(date) || date < from || date > to || seen.has(date))
			return invalidResponse('Invalid, duplicate, or out-of-range EODHD historical price row');
		if (
			typeof close !== 'number' ||
			!Number.isFinite(close) ||
			close <= 0 ||
			typeof volume !== 'number' ||
			!Number.isSafeInteger(volume) ||
			volume < 0
		)
			return invalidResponse('Missing or invalid EODHD historical price fields');
		const hasAnyOhl = !(open == null && high == null && low == null);
		if (
			hasAnyOhl &&
			(typeof open !== 'number' ||
				typeof high !== 'number' ||
				typeof low !== 'number' ||
				![open, high, low].every((price) => Number.isFinite(price) && price > 0) ||
				low > Math.min(open, close) ||
				high < Math.max(open, close))
		)
			return invalidResponse('Invalid EODHD historical OHLC fields');
		seen.add(date);
		const adjustedClose =
			typeof rawAdjustedClose === 'number' &&
			Number.isFinite(rawAdjustedClose) &&
			rawAdjustedClose > 0
				? rawAdjustedClose
				: null;
		rows.push({
			session: date,
			close,
			adjustedClose,
			volume,
			...(hasAnyOhl ? { open: open as number, high: high as number, low: low as number } : {})
		});
	}
	return rows;
}

function parseSplitHistory(payload: unknown, from: string, to: string) {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD historical split response');
	const seen = new Set<string>();
	const rows: { session: string; priceFactor: number }[] = [];
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD historical split row');
		const { date, split } = value;
		if (!isProviderSession(date) || date < from || date > to || seen.has(date))
			return invalidResponse('Invalid, duplicate, or out-of-range EODHD historical split row');
		const match = typeof split === 'string' ? splitPattern.exec(split) : null;
		const newShares = match ? Number(match[1]) : NaN;
		const oldShares = match ? Number(match[2]) : NaN;
		const priceFactor = oldShares / newShares;
		if (
			!match ||
			!Number.isFinite(newShares) ||
			newShares <= 0 ||
			!Number.isFinite(oldShares) ||
			oldShares <= 0 ||
			!Number.isFinite(priceFactor) ||
			priceFactor <= 0
		)
			return invalidResponse('Missing or invalid EODHD historical split fields');
		seen.add(date);
		rows.push({ session: date, priceFactor });
	}
	return rows;
}

function parseListings(payload: unknown, includeEtfs = false): EodhdUsListing[] {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD US listing response');
	const rows: EodhdUsListing[] = [];
	const symbols = new Set<string>();
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD US listing row');
		const { Code, Name, Exchange, Currency, Type, Isin } = value;
		const venueName = typeof Exchange === 'string' ? Exchange.trim().toUpperCase() : '';
		if (Currency !== 'USD') continue;
		const isStock = Type === 'Common Stock' && (venueName === 'NYSE' || venueName === 'NASDAQ');
		const venueMap: Record<string, EodhdUsListing['venue']> = {
			NYSE: 'NYSE',
			NASDAQ: 'Nasdaq',
			'NYSE ARCA': 'NYSE Arca',
			ARCA: 'NYSE Arca',
			NYSEAMERICAN: 'NYSE American',
			'NYSE AMERICAN': 'NYSE American',
			'NYSE MKT': 'NYSE American',
			AMEX: 'NYSE American',
			BATS: 'Cboe BZX',
			'CBOE BZX': 'Cboe BZX',
			'CBOE BZX EXCHANGE': 'Cboe BZX'
		};
		const isEtf = includeEtfs && Type === 'ETF' && venueMap[venueName] !== undefined;
		if (!isStock && !isEtf) continue;
		if (typeof Code !== 'string' || typeof Name !== 'string')
			return invalidResponse('Invalid eligible EODHD US listing metadata');
		const symbol = Code.trim().toUpperCase();
		const name = Name.trim();
		if (!symbol || symbol.length > 16 || !codePattern.test(symbol) || !name || symbols.has(symbol))
			return invalidResponse('Duplicate or invalid eligible EODHD US listing');
		symbols.add(symbol);
		rows.push({
			symbol,
			name,
			venue: venueMap[venueName],
			asset: isEtf ? 'etf' : 'stock',
			identity:
				typeof Isin === 'string' && /^[A-Z0-9]{12}$/.test(Isin)
					? `isin:${Isin}`
					: `${symbol}.${isEtf ? venueMap[venueName].toUpperCase() : venueName}`
		});
	}
	return rows;
}

function parseLiveUs(payload: unknown): EodhdUsLiveQuote[] {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD US live quote response');
	const rows: EodhdUsLiveQuote[] = [];
	const symbols = new Set<string>();
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD US live quote row');
		if (typeof value.code !== 'string') continue;
		const code = value.code.trim().toUpperCase();
		if (!code.endsWith('.US')) continue;
		const symbol = code.slice(0, -3);
		if (!symbol || symbol.length > 16 || !codePattern.test(symbol)) continue;
		if (symbols.has(symbol)) return invalidResponse('Duplicate EODHD US live quote row');
		const timestamp = value.timestamp;
		const close = value.close;
		if (
			typeof timestamp !== 'number' ||
			!Number.isSafeInteger(timestamp) ||
			timestamp <= 0 ||
			timestamp > Math.floor(Number.MAX_SAFE_INTEGER / 1000) ||
			typeof close !== 'number' ||
			!Number.isFinite(close) ||
			close <= 0
		) {
			// In a market-wide response, incomplete quotes should not discard the other symbols.
			continue;
		}
		const rawPreviousClose = value.previousClose;
		const previousClose =
			typeof rawPreviousClose === 'number' &&
			Number.isFinite(rawPreviousClose) &&
			rawPreviousClose > 0
				? rawPreviousClose
				: null;
		const rawVolume = value.volume;
		const volume =
			typeof rawVolume === 'number' && Number.isSafeInteger(rawVolume) && rawVolume >= 0
				? rawVolume
				: null;
		symbols.add(symbol);
		rows.push({ symbol, timestamp: timestamp * 1000, close, previousClose, volume });
	}
	return rows;
}

function parsePrices(
	payload: unknown,
	session: string,
	eligibleSymbols: ReadonlySet<string>
): Map<string, { close: number; volume: number; open?: number; high?: number; low?: number }> {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD US price response');
	const result = new Map<
		string,
		{ close: number; volume: number; open?: number; high?: number; low?: number }
	>();
	const seen = new Set<string>();
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD US price row');
		const { code, date, close, volume, open, high, low } = value;
		if (date !== session || !isProviderSession(date))
			return invalidResponse('Wrong-session EODHD US price row');
		if (typeof code !== 'string') continue;
		const symbol = code.trim().toUpperCase();
		if (!eligibleSymbols.has(symbol)) continue;
		if (seen.has(symbol)) return invalidResponse('Duplicate eligible EODHD US price row');
		seen.add(symbol);
		// One bad or incomplete constituent row should not make the market-wide batch unusable.
		if (
			typeof close !== 'number' ||
			!Number.isFinite(close) ||
			close <= 0 ||
			typeof volume !== 'number' ||
			!Number.isSafeInteger(volume) ||
			volume < 0
		)
			continue;
		const hasAnyOhl = !(open == null && high == null && low == null);
		if (
			hasAnyOhl &&
			(typeof open !== 'number' ||
				typeof high !== 'number' ||
				typeof low !== 'number' ||
				![open, high, low].every((price) => Number.isFinite(price) && price > 0) ||
				low > Math.min(open, close) ||
				high < Math.max(open, close))
		)
			continue;
		result.set(symbol, {
			close,
			volume,
			...(hasAnyOhl ? { open: open as number, high: high as number, low: low as number } : {})
		});
	}
	return result;
}

const bulkPriceHeader = [
	'code',
	'ex',
	'date',
	'open',
	'high',
	'low',
	'close',
	'adjusted_close',
	'volume'
];

function parsePriceCsv(payload: unknown): unknown[] {
	if (typeof payload !== 'string') return invalidResponse('Invalid EODHD US price response');
	const lines = payload.split(/\r?\n/).filter((line) => line.trim() !== '');
	const header = lines
		.shift()
		?.split(',')
		.map((field) => field.trim().toLowerCase());
	if (
		!header ||
		header.length !== bulkPriceHeader.length ||
		header.some((field, index) => field !== bulkPriceHeader[index])
	) {
		return invalidResponse('Invalid EODHD US price CSV header');
	}
	return lines.map((line) => {
		const fields = line.split(',');
		if (fields.length !== bulkPriceHeader.length)
			return invalidResponse('Invalid EODHD US price CSV row');
		const [rawCode, , date, rawOpen, rawHigh, rawLow, rawClose, , rawVolume] = fields;
		const numeric = (value: string): number | null => {
			if (value.trim() === '') return null;
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : Number.NaN;
		};
		return {
			code: rawCode.replace(/^"|"$/g, ''),
			date: date.trim(),
			close: numeric(rawClose),
			volume: numeric(rawVolume),
			open: numeric(rawOpen),
			high: numeric(rawHigh),
			low: numeric(rawLow)
		};
	});
}

const splitPattern = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/;

function parseSplits(
	payload: unknown,
	session: string,
	eligibleSymbols: ReadonlySet<string>
): Map<string, number> {
	if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD US split response');
	const result = new Map<string, number>();
	for (const value of payload) {
		if (!rowObject(value)) return invalidResponse('Invalid EODHD US split row');
		const { code, date, split } = value;
		if (date !== session || !isProviderSession(date))
			return invalidResponse('Wrong-session EODHD US split row');
		if (typeof code !== 'string') continue;
		const symbol = code.trim().toUpperCase();
		if (!eligibleSymbols.has(symbol)) continue;
		const match = typeof split === 'string' ? splitPattern.exec(split) : null;
		const newShares = match ? Number(match[1]) : NaN;
		const oldShares = match ? Number(match[2]) : NaN;
		const inverseRatio = oldShares / newShares;
		if (
			!match ||
			!Number.isFinite(newShares) ||
			newShares <= 0 ||
			!Number.isFinite(oldShares) ||
			oldShares <= 0 ||
			!Number.isFinite(inverseRatio) ||
			inverseRatio <= 0 ||
			result.has(symbol)
		) {
			return invalidResponse('Invalid, duplicate, or wrong-session EODHD US split row');
		}
		result.set(symbol, inverseRatio);
	}
	return result;
}

/** Fetch the US exchange-wide listings, EOD prices, and split events from EODHD. */
export function createEodhdInsightsClient(
	apiKey: string,
	requestFetch?: typeof fetch,
	maxCalls = 5,
	options: EodhdInsightsOptions = {}
): EodhdInsightClient {
	if (typeof apiKey !== 'string' || !apiKey.trim())
		throw new ProviderError(provider, 'invalid_request', 'Missing EODHD API key');
	const request = marketDataRequest(provider, origin, maxCalls, requestFetch);
	let listingsCache: Promise<EodhdUsListing[]> | undefined;
	function load(
		path: string,
		session?: string,
		type?: 'splits' | 'common_stock',
		format: 'json' | 'csv' = 'json'
	) {
		const url = new URL(path, origin);
		url.searchParams.set('api_token', apiKey);
		url.searchParams.set('fmt', format);
		if (session) url.searchParams.set('date', session);
		if (type) url.searchParams.set('type', type);
		return format === 'csv'
			? request(url, undefined, { responseType: 'text', timeoutMs: 45_000 })
			: request(url);
	}
	function getListings(): Promise<EodhdUsListing[]> {
		if (!listingsCache) {
			listingsCache = load(
				'/api/exchange-symbol-list/US',
				undefined,
				options.includeEtfs ? undefined : 'common_stock'
			)
				.then((payload) => parseListings(payload, options.includeEtfs === true))
				.catch((error: unknown) => {
					listingsCache = undefined;
					throw error;
				});
		}
		return listingsCache;
	}
	return {
		async liveUs() {
			const url = new URL('/api/real-time/AAPL.US', origin);
			url.searchParams.set('api_token', apiKey);
			url.searchParams.set('ex', 'US');
			url.searchParams.set('fmt', 'json');
			return parseLiveUs(await request(url, undefined, { timeoutMs: 45_000 }));
		},
		async liveUsdJpy() {
			const pair = 'USDJPY.FOREX';
			const quote = await load(`/api/real-time/${pair}`);
			if (!rowObject(quote) || quote.code !== pair)
				return invalidResponse('Invalid EODHD USD/JPY quote');
			const { close, timestamp } = quote;
			if (
				typeof close !== 'number' ||
				!Number.isFinite(close) ||
				close <= 0 ||
				typeof timestamp !== 'number' ||
				!Number.isSafeInteger(timestamp) ||
				timestamp <= 0 ||
				!Number.isSafeInteger(timestamp * 1000)
			)
				return invalidResponse('Invalid EODHD USD/JPY price or timestamp');
			return { rate: close, quoteTimestamp: timestamp * 1000 };
		},
		async listings() {
			return (await getListings()).map((listing) => ({ ...listing }));
		},
		async prices(session) {
			if (!isProviderSession(session))
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD US session');
			const listings = await getListings();
			const eligibleSymbols = new Set(listings.map(({ symbol }) => symbol));
			return parsePrices(
				parsePriceCsv(await load('/api/eod-bulk-last-day/US', session, undefined, 'csv')),
				session,
				eligibleSymbols
			);
		},
		async splits(session) {
			if (!isProviderSession(session))
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD US session');
			const listings = await getListings();
			const eligibleSymbols = new Set(listings.map(({ symbol }) => symbol));
			return parseSplits(
				await load('/api/eod-bulk-last-day/US', session, 'splits'),
				session,
				eligibleSymbols
			);
		},
		async usdJpy(session) {
			if (!isProviderSession(session))
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD FX session');
			const url = new URL('/api/eod/USDJPY.FOREX', origin);
			url.searchParams.set('api_token', apiKey);
			url.searchParams.set('fmt', 'json');
			url.searchParams.set('from', session);
			url.searchParams.set('to', session);
			const payload = await request(url);
			if (!Array.isArray(payload)) return invalidResponse('Invalid EODHD USD/JPY response');
			let close: number | null = null;
			for (const value of payload) {
				if (!rowObject(value)) return invalidResponse('Invalid EODHD USD/JPY row');
				if (value.date !== session) continue;
				if (
					close !== null ||
					typeof value.close !== 'number' ||
					!Number.isFinite(value.close) ||
					value.close <= 0
				) {
					return invalidResponse('Invalid or duplicate exact-date EODHD USD/JPY row');
				}
				close = value.close;
			}
			return close;
		},
		async history(symbol, from, to) {
			const ticker = checkedRange(symbol, from, to);
			const url = new URL(`/api/eod/${ticker}`, origin);
			url.searchParams.set('api_token', apiKey);
			url.searchParams.set('fmt', 'json');
			url.searchParams.set('from', from);
			url.searchParams.set('to', to);
			return parseHistory(await request(url), from, to);
		},
		async splitHistory(symbol, from, to) {
			const ticker = checkedRange(symbol, from, to);
			const url = new URL(`/api/splits/${ticker}`, origin);
			url.searchParams.set('api_token', apiKey);
			url.searchParams.set('fmt', 'json');
			url.searchParams.set('from', from);
			url.searchParams.set('to', to);
			return parseSplitHistory(await request(url), from, to);
		},
		async usage() {
			const url = new URL('/api/user', origin);
			url.searchParams.set('api_token', apiKey);
			url.searchParams.set('fmt', 'json');
			const payload = await request(url);
			if (!rowObject(payload)) return null;
			const numeric = (value: unknown): number | null => {
				const parsed =
					typeof value === 'number'
						? value
						: typeof value === 'string' && /^\d+$/.test(value)
							? Number(value)
							: NaN;
				return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
			};
			const dailyLimit = numeric(payload.dailyRateLimit);
			const calls = numeric(payload.apiRequests);
			// EODHD reports purchased call credits separately from the daily base limit.
			// Treat absent or malformed values as zero and never expose other account fields.
			const extraLimit = numeric(payload.extraLimit) ?? 0;
			const rawDate = payload.apiRequestsDate;
			const date = typeof rawDate === 'string' ? rawDate.slice(0, 10) : '';
			if (dailyLimit === null || dailyLimit === 0 || calls === null || !isProviderSession(date))
				return null;
			return { dailyLimit, calls, date, extraLimit };
		}
	};
}
