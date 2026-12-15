import type { Asset, Bar, Capability, DailyBatchProvider, Instrument } from '@trendivis/contracts';
import { marketConfig } from './calendar.ts';
import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://api.jquants.com';
const masterEndpoint = '/v2/equities/master';
const barsEndpoint = '/v2/equities/bars/daily';
const topixEndpoint = '/v2/indices/bars/daily/topix';
const topixSymbol = 'TOPIX';
const market = 'JP';
const provider = 'jquants';
const maxHistoryDays = 20 * 366;
const dayMs = 86_400_000;
const issueCode = /^[A-Z0-9]{4}[0-9]$/;
const mappedCategories: Readonly<Record<string, Asset>> = {
	'011': 'stock',
	'014': 'etf',
	'021': 'stock',
	'023': 'etf',
	'024': 'stock'
};
const excludedCategories = new Set(['012', '013', '022']);
const adjustmentKinds = new Map<string, NonNullable<Bar['adjustment']>['kind']>([
	['1', 'split'],
	['2', 'reverse_split'],
	['3', 'rights_issue']
]);
const capabilities: Capability = {
	history: true,
	bulk: true,
	news: false,
	fundamentals: false,
	externalAI: false,
	publicDisplay: false,
	maxHistoryDays: null
};

export interface JQuantsProviderConfig {
	apiKey: string;
	fetch?: typeof fetch;
	maxCalls?: number;
	now?: () => Date;
}

export interface JQuantsProvider extends DailyBatchProvider {
	instrument(symbol: string, date: string): Promise<Instrument | null>;
	/** Fetches one page of a dated master. Known excluded products have a null instrument. */
	datedMasterPage(
		date: string,
		cursor?: string
	): Promise<{ items: MasterEntry[]; cursor?: string }>;
	/** Fetches one page of raw prices. `skipped` counts rows with no executions. */
	dailyPricePage(
		date: string,
		cursor?: string
	): Promise<{ items: { code: string; bar: Bar }[]; skipped: number; cursor?: string }>;
}

interface MasterFilters {
	date?: string;
	code?: string;
}

interface MasterEntry {
	code: string;
	instrument: Instrument | null;
}

interface PriceEntry {
	code: string;
	session: string;
	prices: Pick<Bar, 'open' | 'high' | 'low' | 'close' | 'volume' | 'adjustment'> | null;
}

type PageRequest = (cursor?: string) => Promise<{ cursor?: string }>;

export function jQuantsIssueCode(symbol: string): string {
	const trimmed = symbol.trim();
	if (!/^[A-Za-z0-9]{4}[0-9]?$/.test(trimmed)) throw invalidRequest('Invalid J-Quants issue code');
	const normalized = trimmed.toUpperCase();
	return normalized.length === 4 ? `${normalized}0` : normalized;
}

export function jQuantsInstrumentSymbol(symbol: string): string {
	return symbol.trim().toUpperCase() === topixSymbol ? topixSymbol : jQuantsIssueCode(symbol);
}

function invalidRequest(message: string) {
	return new ProviderError(provider, 'invalid_request', message);
}

function invalidResponse(message: string) {
	return new ProviderError(provider, 'invalid_response', message);
}

function requireIssueCode(value: unknown): string {
	if (typeof value !== 'string' || !issueCode.test(value))
		throw invalidResponse('Invalid J-Quants issue code');
	return value;
}

function instrumentId(code: string) {
	return `${provider}:${code}`;
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw invalidResponse('Invalid J-Quants response object');
	}
	return value as Record<string, unknown>;
}

function checkedCursor(value: unknown, error = invalidResponse): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
		throw error('Invalid J-Quants pagination cursor');
	}
	return value;
}

async function consumePages(request: PageRequest) {
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await request(cursor);
		cursor = page.cursor;
		if (cursor !== undefined) {
			if (seen.has(cursor)) throw invalidResponse('Repeated J-Quants pagination cursor');
			seen.add(cursor);
		}
	} while (cursor !== undefined);
}

function parseMaster(value: unknown, expectedDate?: string): MasterEntry {
	const { Date: date, Code, CoName, CoNameEn, ProdCat, Mkt, S33 } = object(value);
	const code = requireIssueCode(Code);
	if (!isProviderSession(date) || (expectedDate !== undefined && date !== expectedDate)) {
		throw invalidResponse('J-Quants master date did not match the requested JPX trading session');
	}
	if (
		typeof CoName !== 'string' ||
		typeof CoNameEn !== 'string' ||
		(!CoName.trim() && !CoNameEn.trim())
	) {
		throw invalidResponse('Missing J-Quants company name');
	}
	if (typeof ProdCat !== 'string') throw invalidResponse('Invalid J-Quants product category');
	if (excludedCategories.has(ProdCat)) return { code, instrument: null };
	if (!Object.hasOwn(mappedCategories, ProdCat))
		throw invalidResponse('Unknown J-Quants product category');

	const en = CoNameEn.trim();
	const ja = CoName.trim();
	return {
		code,
		instrument: {
			id: instrumentId(code),
			provider,
			symbol: code,
			name: en || ja,
			localizedNames: { ...(en ? { en } : {}), ...(ja ? { ja } : {}) },
			market,
			mic: marketConfig.JP.mic,
			currency: marketConfig.JP.currency,
			timezone: marketConfig.JP.timezone,
			asset: mappedCategories[ProdCat],
			jquants: {
				prodCat: ProdCat,
				...(typeof Mkt === 'string' ? { marketCode: Mkt } : {}),
				...(typeof S33 === 'string' ? { s33Code: S33 } : {})
			}
		}
	};
}

function positiveNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parseAdjustment(factor: unknown, eventType: unknown): Bar['adjustment'] {
	if (factor == null) return undefined;
	if (!positiveNumber(factor)) throw invalidResponse('Invalid J-Quants adjustment factor');
	if (factor === 1 && eventType == null) return { factor, kind: 'none' };
	const knownKind = typeof eventType === 'string' ? adjustmentKinds.get(eventType) : undefined;
	return { factor, kind: knownKind ?? 'unknown' };
}

function parsePrice(value: unknown): PriceEntry {
	const {
		Date: session,
		Code,
		O: open,
		H: high,
		L: low,
		C: close,
		Vo: volume,
		Va: turnover,
		AdjFactor,
		ExRT
	} = object(value);
	const code = requireIssueCode(Code);
	if (!isProviderSession(session)) throw invalidResponse('Invalid J-Quants bar session');
	const adjustment = parseAdjustment(AdjFactor, ExRT);
	if ([open, high, low, close, volume, turnover].every((value) => value === null)) {
		// The vendor includes listed issues without executions. There is no OHLC bar to emit.
		return { code, session, prices: null };
	}
	if (
		!positiveNumber(open) ||
		!positiveNumber(high) ||
		!positiveNumber(low) ||
		!positiveNumber(close) ||
		!positiveNumber(volume) ||
		!positiveNumber(turnover) ||
		high < Math.max(open, close) ||
		low > Math.min(open, close)
	) {
		throw invalidResponse('Invalid J-Quants OHLCV');
	}
	return {
		code,
		session,
		prices: { open, high, low, close, volume, ...(adjustment === undefined ? {} : { adjustment }) }
	};
}

function parseTopixPrice(value: unknown): PriceEntry {
	const { Date: session, O: open, H: high, L: low, C: close } = object(value);
	if (!isProviderSession(session)) throw invalidResponse('Invalid TOPIX bar session');
	if (
		!positiveNumber(open) ||
		!positiveNumber(high) ||
		!positiveNumber(low) ||
		!positiveNumber(close) ||
		high < Math.max(open, close) ||
		low > Math.min(open, close)
	) {
		throw invalidResponse('Invalid TOPIX OHLC');
	}
	return { code: topixSymbol, session, prices: { open, high, low, close, volume: null } };
}

async function toBar(
	{ code, session, prices }: PriceEntry,
	availableAt: string
): Promise<Bar | null> {
	if (prices === null) return null;
	const { open, high, low, close, volume, adjustment } = prices;
	const rawSource = [code, session, open, high, low, close, volume];
	const source = new TextEncoder().encode(
		JSON.stringify(
			adjustment === undefined ? rawSource : [...rawSource, [adjustment.factor, adjustment.kind]]
		)
	);
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', source));
	const revision = Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('');
	return {
		session,
		...prices,
		availableAt,
		adjustedClose: null,
		basis: 'raw',
		revision: `jquants-v2-${revision}`
	};
}

export function createJQuantsProvider(config: JQuantsProviderConfig): JQuantsProvider {
	const apiKey = config.apiKey.trim();
	if (!/^[\x21-\x7e]+$/.test(apiKey)) throw invalidRequest('A valid J-Quants API key is required');
	const headers = { 'x-api-key': apiKey };
	const request = marketDataRequest(provider, origin, config.maxCalls ?? 5, config.fetch);
	const now = config.now ?? (() => new Date());
	let datedMaster: { date: string; entries: Promise<Map<string, Instrument | null>> } | undefined;

	async function page(path: string, query: Record<string, string>, suppliedCursor?: string) {
		const cursor = checkedCursor(suppliedCursor, invalidRequest);
		const url = new URL(path, origin);
		url.search = new URLSearchParams(query).toString();
		if (cursor !== undefined) url.searchParams.set('pagination_key', cursor);
		const { data, pagination_key } = object(await request(url, headers));
		if (!Array.isArray(data)) throw invalidResponse('Invalid J-Quants response data');
		const next = pagination_key === '' ? undefined : checkedCursor(pagination_key);
		if (next !== undefined && next === cursor)
			throw invalidResponse('Repeated J-Quants pagination cursor');
		return { data, cursor: next };
	}

	async function masterPage({ date, code: expectedCode }: MasterFilters, cursor?: string) {
		const query = {
			...(date === undefined ? {} : { date }),
			...(expectedCode === undefined ? {} : { code: expectedCode })
		};
		const response = await page(masterEndpoint, query, cursor);
		const entries = new Map<string, Instrument | null>();
		for (const value of response.data) {
			const { code, instrument } = parseMaster(value, date);
			if (expectedCode !== undefined && code !== expectedCode) {
				throw invalidResponse('Mismatched J-Quants master issue code');
			}
			if (entries.has(code)) throw invalidResponse('Duplicate J-Quants master issue');
			entries.set(code, instrument);
		}
		return { entries, cursor: response.cursor };
	}

	async function readDailyPrices(date: string, cursor?: string) {
		if (!isProviderSession(date)) throw invalidRequest('Invalid J-Quants daily session');
		const result = await page(barsEndpoint, { date }, cursor);
		const observedAt = now().toISOString();
		const seen = new Set<string>();
		const prices = result.data.map((row) => {
			const price = parsePrice(row);
			if (price.session !== date) throw invalidResponse('Mismatched J-Quants daily session');
			if (seen.has(price.code)) throw invalidResponse('Duplicate J-Quants daily issue');
			seen.add(price.code);
			return price;
		});
		return { prices, observedAt, cursor: result.cursor };
	}

	async function loadMaster(filters: MasterFilters) {
		const entries = new Map<string, Instrument | null>();
		await consumePages(async (cursor) => {
			const next = await masterPage(filters, cursor);
			for (const [code, instrument] of next.entries) {
				if (entries.has(code)) throw invalidResponse('Duplicate J-Quants master issue');
				entries.set(code, instrument);
			}
			return next;
		});
		return entries;
	}

	async function instrumentsForDate(date: string) {
		if (datedMaster?.date !== date) {
			datedMaster = { date, entries: loadMaster({ date }) };
		}
		const pending = datedMaster;
		try {
			return await pending.entries;
		} catch (error) {
			if (datedMaster === pending) datedMaster = undefined;
			throw error;
		}
	}

	return {
		capabilities: async () => ({ ...capabilities }),
		async instruments(cursor) {
			const result = await masterPage({}, cursor);
			const items = [...result.entries.values()].filter((instrument) => instrument !== null);
			return result.cursor === undefined ? { items } : { items, cursor: result.cursor };
		},
		async datedMasterPage(date, cursor) {
			if (!isProviderSession(date)) throw invalidRequest('Invalid J-Quants master date');
			const result = await masterPage({ date }, cursor);
			const items = Array.from(result.entries, ([code, instrument]) => ({ code, instrument }));
			return result.cursor === undefined ? { items } : { items, cursor: result.cursor };
		},
		async dailyPricePage(date, cursor) {
			const result = await readDailyPrices(date, cursor);
			const items = (
				await Promise.all(
					result.prices.map(async (price) => {
						const bar = await toBar(price, result.observedAt);
						return bar === null ? null : { code: price.code, bar };
					})
				)
			).filter((item) => item !== null);
			const skipped = result.prices.length - items.length;
			return result.cursor === undefined
				? { items, skipped }
				: { items, skipped, cursor: result.cursor };
		},
		async instrument(symbol, date) {
			if (!isProviderSession(date)) throw invalidRequest('Invalid J-Quants master date');
			const code = jQuantsInstrumentSymbol(symbol);
			if (code === topixSymbol) {
				return {
					id: instrumentId(code),
					provider,
					symbol: code,
					name: 'TOPIX',
					localizedNames: { en: 'TOPIX', ja: '東証株価指数' },
					market,
					mic: marketConfig.JP.mic,
					currency: marketConfig.JP.currency,
					timezone: marketConfig.JP.timezone,
					asset: 'index'
				};
			}
			const entries = await loadMaster({ code, date });
			return entries.get(code) ?? null;
		},
		async bars(instrument, from, to) {
			const code = instrument.symbol;
			const topix = code === topixSymbol;
			if (
				(topix
					? instrument.asset !== 'index' || instrument.currency !== marketConfig.JP.currency
					: !issueCode.test(code)) ||
				instrument.provider !== provider ||
				instrument.market !== market ||
				instrument.id !== instrumentId(code)
			) {
				throw invalidRequest('Mismatched J-Quants instrument');
			}
			if (
				!isProviderSession(from) ||
				!isProviderSession(to) ||
				from > to ||
				(Date.parse(to) - Date.parse(from)) / dayMs > maxHistoryDays
			) {
				throw invalidRequest('Invalid J-Quants history date range');
			}
			const seen = new Set<string>();
			const bars: Bar[] = [];
			const endpoint = topix ? topixEndpoint : barsEndpoint;
			const query: Record<string, string> = topix ? { from, to } : { code, from, to };
			const parse = topix ? parseTopixPrice : parsePrice;
			await consumePages(async (cursor) => {
				const result = await page(endpoint, query, cursor);
				const observedAt = now().toISOString();
				const mapped = result.data.map((row) => {
					const price = parse(row);
					if (price.code !== code) throw invalidResponse('Mismatched J-Quants history issue code');
					if (price.session < from || price.session > to)
						throw invalidResponse('Mismatched J-Quants history date range');
					if (seen.has(price.session)) throw invalidResponse('Duplicate J-Quants history session');
					seen.add(price.session);
					return toBar(price, observedAt);
				});
				for (const bar of await Promise.all(mapped)) {
					if (bar !== null) bars.push(bar);
				}
				return result;
			});
			return bars.sort((left, right) => left.session.localeCompare(right.session));
		},
		async dailyBatch(date, cursor) {
			const result = await readDailyPrices(date, cursor);
			const prices = result.prices.filter((price) => price.prices !== null);

			const metadata =
				prices.length > 0 ? await instrumentsForDate(date) : new Map<string, Instrument | null>();
			const items = (
				await Promise.all(
					prices.map(async (price) => {
						const instrument = metadata.get(price.code);
						if (instrument === undefined)
							throw invalidResponse('J-Quants daily issue is missing from listed master');
						const bar = instrument === null ? null : await toBar(price, result.observedAt);
						return instrument !== null && bar !== null
							? {
									instrument: { ...instrument, localizedNames: { ...instrument.localizedNames } },
									bar
								}
							: null;
					})
				)
			).filter((item) => item !== null);
			return result.cursor === undefined ? { items } : { items, cursor: result.cursor };
		},
		estimateCalls(operation, count) {
			return count * (operation === 'dailyBatch' ? 2 : 1);
		}
	};
}
