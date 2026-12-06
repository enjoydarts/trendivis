import type { Asset, Bar, Instrument, MarketDataProvider } from '@trendivis/contracts';
import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://eodhd.com';
const provider = 'eodhd';
const symbolPattern = /^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/;

export function eodhdTicker(value: string): string {
	const ticker = value.trim().toUpperCase().replace(/\.US$/, '');
	if (ticker.length > 16 || !symbolPattern.test(ticker))
		throw new ProviderError(provider, 'invalid_request', 'Use a valid EODHD ticker');
	return ticker;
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

function instrumentId(symbol: string): string {
	return `eodhd:US:${symbol}`;
}

function mapListings(payload: unknown, symbols: ReadonlySet<string>): Map<string, Instrument> {
	if (!Array.isArray(payload))
		throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD listing response');
	const listings = new Map<string, Instrument>();
	for (const row of payload) {
		if (!rowObject(row))
			throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD listing row');
		const { Code, Name, Exchange, Currency, Type } = row;
		const mic =
			typeof Exchange === 'string' ? venues.get(Exchange.trim().toUpperCase()) : undefined;
		const asset = typeof Type === 'string' ? assetTypes.get(Type.trim().toUpperCase()) : undefined;
		if (
			typeof Code !== 'string' ||
			!symbols.has(Code) ||
			listings.has(Code) ||
			typeof Name !== 'string' ||
			!Name.trim() ||
			Currency !== 'USD' ||
			!mic ||
			!asset
		) {
			throw new ProviderError(
				provider,
				'invalid_response',
				'Invalid or unsupported EODHD listing metadata'
			);
		}
		const name = Name.trim();
		listings.set(Code, {
			id: instrumentId(Code),
			provider,
			symbol: Code,
			name,
			localizedNames: { en: name },
			market: 'US',
			mic,
			currency: Currency,
			timezone: 'America/New_York',
			asset
		});
	}
	if (listings.size !== symbols.size)
		throw new ProviderError(provider, 'invalid_response', 'Incomplete EODHD listing response');
	return listings;
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

async function mapPrices(
	payload: unknown,
	symbol: string,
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
			const { date, open, high, low, close, volume, adjusted_close } = row;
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
				volumeBasis: 'split_adjusted',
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
	const symbolSet = new Set(symbols);
	if (!symbols.length || symbolSet.size !== symbols.length) {
		throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD symbol list');
	}
	const request = marketDataRequest(provider, origin, config.maxCalls ?? 20, config.fetch);
	const now = config.now ?? (() => new Date());
	let cachedListings: Promise<Map<string, Instrument>> | undefined;

	function endpoint(path: string): URL {
		const url = new URL(path, origin);
		url.searchParams.set('api_token', config.apiKey);
		url.searchParams.set('fmt', 'json');
		return url;
	}

	function getListings(): Promise<Map<string, Instrument>> {
		if (cachedListings) return cachedListings;
		const url = endpoint('/api/exchange-symbol-list/US');
		url.searchParams.set('symbols', symbols.join(','));
		cachedListings = request(url)
			.then((payload) => mapListings(payload, symbolSet))
			.catch((error: unknown) => {
				cachedListings = undefined;
				throw error;
			});
		return cachedListings;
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
			const listings = await getListings();
			return {
				items: symbols.map((symbol) => {
					const instrument = listings.get(symbol)!;
					return { ...instrument, localizedNames: { ...instrument.localizedNames } };
				})
			};
		},
		async bars(instrument, from, to) {
			if (!isProviderSession(from) || !isProviderSession(to) || from > to) {
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD date range');
			}
			const { symbol } = instrument;
			if (
				!symbolSet.has(symbol) ||
				instrument.provider !== provider ||
				instrument.id !== instrumentId(symbol)
			) {
				throw new ProviderError(provider, 'invalid_request', 'Unknown EODHD instrument');
			}
			const listing = (await getListings()).get(symbol)!;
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
			const url = endpoint(`/api/eod/${encodeURIComponent(symbol)}.US`);
			url.searchParams.set('period', 'd');
			url.searchParams.set('from', from);
			url.searchParams.set('to', to);
			const payload = await request(url);
			const observed = now();
			if (!Number.isFinite(observed.getTime())) {
				throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD observation clock');
			}
			return mapPrices(payload, symbol, from, to, observed.toISOString());
		},
		estimateCalls(operation, count) {
			if (operation === 'instruments') return 1;
			// A cold history call needs one listing request before the per-symbol requests.
			if (operation === 'bars' && count > 0) return count + 1;
			return 0;
		}
	};
}
