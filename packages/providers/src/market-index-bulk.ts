import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origins = {
	eodhd: 'https://eodhd.com',
	jquants: 'https://api.jquants.com'
} as const;

export interface DailyMarketIndexRow {
	code: string;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number;
}

export interface DailyMarketIndexResult {
	rows: DailyMarketIndexRow[];
	complete: boolean;
}

function invalid(provider: 'eodhd' | 'jquants', message: string): ProviderError {
	return new ProviderError(provider, 'invalid_response', message);
}

function object(provider: 'eodhd' | 'jquants', value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw invalid(provider, 'Invalid index response row');
	}
	return value as Record<string, unknown>;
}

function nullablePrice(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new Error('Invalid index price');
	}
	return value;
}

function mapRows(
	provider: 'eodhd' | 'jquants',
	values: unknown,
	date: string,
	fields: { code: string; date: string; open: string; high: string; low: string; close: string }
): DailyMarketIndexRow[] {
	if (!Array.isArray(values)) throw invalid(provider, 'Invalid index response rows');
	const seen = new Set<string>();
	return values.map((value) => {
		try {
			const row = object(provider, value);
			const code = row[fields.code];
			if (
				typeof code !== 'string' ||
				!code.trim() ||
				code !== code.trim() ||
				seen.has(code) ||
				row[fields.date] !== date
			) {
				throw new Error('Invalid index identity');
			}
			const close = nullablePrice(row[fields.close]);
			if (close === null) throw new Error('Missing index close');
			const result = {
				code,
				open: nullablePrice(row[fields.open]),
				high: nullablePrice(row[fields.high]),
				low: nullablePrice(row[fields.low]),
				close
			};
			seen.add(code);
			return result;
		} catch {
			throw invalid(provider, 'Invalid or duplicate dated index row');
		}
	});
}

/** Fetches every available daily index close (and optional OHLC) for one session. */
export async function fetchDailyMarketIndices(
	provider: 'eodhd' | 'jquants',
	apiKey: string,
	date: string,
	fetchImpl: typeof fetch = globalThis.fetch,
	maxCalls = 100
): Promise<DailyMarketIndexResult> {
	if (!apiKey.trim() || !isProviderSession(date)) {
		throw new ProviderError(
			provider,
			'invalid_request',
			'Provide an API key and valid session date'
		);
	}
	const request = marketDataRequest(provider, origins[provider], maxCalls, fetchImpl);
	if (provider === 'eodhd') {
		const url = new URL('/api/eod-bulk-last-day/INDX', origins.eodhd);
		url.searchParams.set('api_token', apiKey);
		url.searchParams.set('date', date);
		url.searchParams.set('fmt', 'json');
		const payload = await request(url);
		return {
			rows: mapRows('eodhd', payload, date, {
				code: 'code',
				date: 'date',
				open: 'open',
				high: 'high',
				low: 'low',
				close: 'close'
			}),
			complete: true
		};
	}

	const rows: DailyMarketIndexRow[] = [];
	const seenCodes = new Set<string>();
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	let calls = 0;
	do {
		const url = new URL('/v2/indices/bars/daily', origins.jquants);
		url.searchParams.set('date', date);
		if (cursor) url.searchParams.set('pagination_key', cursor);
		const payload = object(provider, await request(url, { 'x-api-key': apiKey }));
		const pageRows = mapRows('jquants', payload.data, date, {
			code: 'Code',
			date: 'Date',
			open: 'O',
			high: 'H',
			low: 'L',
			close: 'C'
		});
		for (const row of pageRows) {
			if (seenCodes.has(row.code)) {
				throw invalid('jquants', 'Duplicate index code across pages');
			}
			seenCodes.add(row.code);
			rows.push(row);
		}
		calls++;
		const next = payload.pagination_key;
		if (next === undefined || next === null || next === '') return { rows, complete: true };
		if (typeof next !== 'string' || next.length > 4096 || seenCursors.has(next)) {
			throw invalid('jquants', 'Invalid or repeated pagination cursor');
		}
		seenCursors.add(next);
		cursor = next;
	} while (calls < maxCalls);
	return { rows, complete: false };
}
