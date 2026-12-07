import type { Bar, Market, PriceBasis } from '@trendivis/contracts';
import { marketConfig } from './calendar.ts';
import { parseCsvRecords, validateBar } from './csv.ts';
import { exchangeCalendarCoverage, exchangeSessions } from './exchange-calendar.ts';
import { isProviderSession } from './live-http.ts';

export const CSV_PRICE_LIMITS = {
	fileBytes: 1024 * 1024,
	rows: 2000,
	symbols: 16,
	rowsPerSymbol: 366,
	columns: 16,
	cellBytes: 128,
	issues: 10
} as const;

export interface OwnerCsvMetadataInput {
	market: Market;
	mic: string;
	asset: 'stock' | 'etf' | 'index';
	basis: PriceBasis;
	adjustedCloseBasis?: Exclude<PriceBasis, 'raw'> | null;
	volumeBasis?: Bar['volumeBasis'] | null;
}

export interface OwnerCsvMetadata extends OwnerCsvMetadataInput {
	currency: 'JPY' | 'USD';
	timezone: 'Asia/Tokyo' | 'America/New_York';
	adjustedCloseBasis: Exclude<PriceBasis, 'raw'> | null;
	volumeBasis: NonNullable<Bar['volumeBasis']> | null;
}

type Prices = Pick<Bar, 'session' | 'open' | 'high' | 'low' | 'close' | 'volume' | 'adjustedClose'>;
export interface OwnerCsvRow extends Prices {
	line: number;
}
export interface ParsedCsvPrices {
	metadata: OwnerCsvMetadata;
	groups: { symbol: string; rows: OwnerCsvRow[] }[];
	rowCount: number;
	from: string;
	to: string;
}

export interface CsvPriceIssue {
	line: number | null;
	field: string | null;
	code: string;
}
export class CsvPriceParseError extends Error {
	readonly status: 400 | 413 | 422;
	readonly code: string;
	readonly issues: CsvPriceIssue[];

	constructor(status: 400 | 413 | 422, code: string, issues: CsvPriceIssue[]) {
		super(code);
		this.name = 'CsvPriceParseError';
		this.status = status;
		this.code = code;
		this.issues = issues;
	}
}

function fail(
	code: string,
	line: number | null,
	field: string | null = null,
	status: 400 | 413 | 422 = 422
): never {
	throw new CsvPriceParseError(status, code, [{ code, line, field }]);
}

const mics = { JP: ['XTKS', 'XXXX'], US: ['XNAS', 'XNYS', 'ARCX', 'BATS', 'XASE', 'XXXX'] };

export function parseOwnerCsvMetadata(input: unknown): OwnerCsvMetadata {
	if (!input || typeof input !== 'object' || Array.isArray(input))
		fail('invalid_metadata', null, null, 400);
	const values = input as Record<string, unknown>;
	const { market, mic, asset, basis, adjustedCloseBasis = null, volumeBasis = null } = values;
	if (market !== 'JP' && market !== 'US') fail('invalid_metadata', null, 'market', 400);
	if (typeof mic !== 'string' || !mics[market].includes(mic))
		fail('invalid_metadata', null, 'mic', 400);
	if (asset !== 'stock' && asset !== 'etf' && asset !== 'index')
		fail('invalid_metadata', null, 'asset', 400);
	if (basis !== 'raw' && basis !== 'split_adjusted' && basis !== 'total_return_adjusted')
		fail('invalid_metadata', null, 'basis', 400);
	if (
		adjustedCloseBasis !== null &&
		(basis !== 'raw' ||
			(adjustedCloseBasis !== 'split_adjusted' && adjustedCloseBasis !== 'total_return_adjusted'))
	)
		fail('invalid_metadata', null, 'adjustedCloseBasis', 400);
	if (volumeBasis !== null && volumeBasis !== 'raw' && volumeBasis !== 'split_adjusted')
		fail('invalid_metadata', null, 'volumeBasis', 400);
	const { currency, timezone } = marketConfig[market];
	if (values.currency !== undefined && values.currency !== currency)
		fail('invalid_metadata', null, 'currency', 400);
	if (values.timezone !== undefined && values.timezone !== timezone)
		fail('invalid_metadata', null, 'timezone', 400);
	return { market, mic, asset, basis, adjustedCloseBasis, volumeBasis, currency, timezone };
}

const required = ['symbol', 'date', 'open', 'high', 'low', 'close'];
const supported = new Set([...required, 'volume', 'adjusted_close']);
const symbolPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function parseNumber(raw: string, field: string, line: number): number {
	const value = Number(raw);
	if (numeric.exec(raw)?.[0] !== raw || !Number.isFinite(value))
		fail('invalid_number', line, field);
	return Object.is(value, -0) ? 0 : value;
}

export function parseOwnerCsv(bytes: Uint8Array, metadata: unknown, now: number): ParsedCsvPrices {
	if (bytes.byteLength > CSV_PRICE_LIMITS.fileBytes) fail('file_too_large', null, null, 413);
	if (!Number.isFinite(now)) throw new RangeError('Invalid CSV import clock');
	const declared = parseOwnerCsvMetadata(metadata);
	let csv: string;
	try {
		csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		fail('invalid_utf8', null, null, 400);
	}
	const [header, ...records] = parseCsvRecords(csv, {
		records: CSV_PRICE_LIMITS.rows + 1,
		columns: CSV_PRICE_LIMITS.columns,
		cellBytes: CSV_PRICE_LIMITS.cellBytes,
		error: (code, line) => fail(code, line, null, code === 'invalid_quoting' ? 422 : 413)
	});
	if (!header) fail('empty_file', null);
	const { fields } = header;
	if (
		new Set(fields).size !== fields.length ||
		!required.every((field) => fields.includes(field)) ||
		fields.some((field) => !supported.has(field))
	)
		fail('invalid_header', header.line);
	if (!records.length) fail('empty_file', header.line);
	const indexes = new Map(fields.map((field, index) => [field, index]));
	const coverage = exchangeCalendarCoverage(declared.market);
	const schedule = new Map(
		exchangeSessions(declared.market, coverage.from, coverage.to)!.map(({ date, closesAt }) => [
			date,
			Date.parse(closesAt)
		])
	);
	const groups = new Map<string, { rows: OwnerCsvRow[]; sessions: Set<string> }>();
	const issues: CsvPriceIssue[] = [];
	let from = coverage.to;
	let to = coverage.from;
	for (const { line, fields: row } of records) {
		try {
			if (row.length !== fields.length) fail('invalid_row_width', line);
			const get = (field: string) => row[indexes.get(field) ?? -1] ?? '';
			const rawSymbol = get('symbol');
			if (symbolPattern.exec(rawSymbol)?.[0] !== rawSymbol) fail('invalid_symbol', line, 'symbol');
			const symbol = rawSymbol.toUpperCase();
			const session = get('date');
			if (!isProviderSession(session)) fail('invalid_date', line, 'date');
			if (session < coverage.from || session > coverage.to)
				fail('calendar_unavailable', line, 'date');
			const close = schedule.get(session);
			if (close === undefined) fail('closed_session', line, 'date');
			if (close > now) fail('session_open', line, 'date');
			const group = groups.get(symbol);
			if (!group && groups.size === CSV_PRICE_LIMITS.symbols)
				fail('too_many_symbols', line, 'symbol', 413);
			if (group?.sessions.has(session)) fail('duplicate_session', line, 'date');
			if ((group?.rows.at(-1)?.session ?? '') > session) fail('unordered_session', line, 'date');
			if (group?.rows.length === CSV_PRICE_LIMITS.rowsPerSymbol)
				fail('too_many_symbol_rows', line, 'date', 413);

			const volume = get('volume');
			const adjustedClose = get('adjusted_close');
			if (volume && declared.volumeBasis === null) fail('volume_basis_required', line, 'volume');
			if (adjustedClose && declared.adjustedCloseBasis === null)
				fail('adjusted_close_basis_required', line, 'adjusted_close');
			const bar = {
				line,
				session,
				open: parseNumber(get('open'), 'open', line),
				high: parseNumber(get('high'), 'high', line),
				low: parseNumber(get('low'), 'low', line),
				close: parseNumber(get('close'), 'close', line),
				volume: volume ? parseNumber(volume, 'volume', line) : null,
				adjustedClose: adjustedClose ? parseNumber(adjustedClose, 'adjusted_close', line) : null
			};
			try {
				validateBar(bar);
			} catch {
				fail('invalid_ohlc', line);
			}
			const destination = group ?? { rows: [], sessions: new Set<string>() };
			destination.rows.push(bar);
			destination.sessions.add(session);
			groups.set(symbol, destination);
			if (session < from) from = session;
			if (session > to) to = session;
		} catch (error) {
			if (!(error instanceof CsvPriceParseError) || error.status !== 422) throw error;
			issues.push(...error.issues);
			if (issues.length === CSV_PRICE_LIMITS.issues) break;
		}
	}
	if (issues.length) throw new CsvPriceParseError(422, issues[0].code, issues);
	return {
		metadata: declared,
		rowCount: records.length,
		from,
		to,
		groups: [...groups.keys()].sort().map((symbol) => ({ symbol, rows: groups.get(symbol)!.rows }))
	};
}
