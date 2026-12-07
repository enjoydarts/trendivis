import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exchangeSessions } from './exchange-calendar.ts';
import { CSV_PRICE_LIMITS, CsvPriceParseError, parseOwnerCsv } from './owner-csv.ts';

const header = 'symbol,date,open,high,low,close';
const fields = '10,12,9,11';
const metadata = { market: 'JP', mic: 'XTKS', asset: 'stock', basis: 'raw' };
const now = Date.parse('2026-12-01T00:00:00Z');
const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (text: string, options: unknown = metadata, cutoff = now) =>
	parseOwnerCsv(bytes(text), options, cutoff);

function invalid(action: () => unknown, code: string, line?: number) {
	assert.throws(action, (error) => {
		assert.ok(error instanceof CsvPriceParseError);
		assert.ok(
			error.issues.some(
				(issue) => issue.code === code && (line === undefined || issue.line === line)
			)
		);
		return true;
	});
}

test('normalizes declared metadata and parses quoted CRLF records without losing leading zeros', () => {
	const parsed = parse(
		`\uFEFF${header},volume,adjusted_close\r\n"001a",2026-11-24,${fields},0,10\r\n001A,2026-11-25,${fields},,\r\n`,
		{ ...metadata, volumeBasis: 'raw', adjustedCloseBasis: 'split_adjusted' }
	);
	assert.deepEqual(parsed.metadata, {
		...metadata,
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		volumeBasis: 'raw',
		adjustedCloseBasis: 'split_adjusted'
	});
	assert.equal(parsed.groups[0].symbol, '001A');
	assert.deepEqual(
		parsed.groups[0].rows.map(({ line, volume, adjustedClose }) => [line, volume, adjustedClose]),
		[
			[2, 0, 10],
			[3, null, null]
		]
	);
	assert.equal(parsed.rowCount, 2);
	assert.equal(parsed.from, '2026-11-24');
	assert.equal(parsed.to, '2026-11-25');
});

test('requires explicit bases, exact headers and ascending unique local sessions', () => {
	invalid(() => parse(`${header},close_adj\nT,2026-11-24,${fields},9`), 'invalid_header', 1);
	invalid(() => parse(`${header},volume\nT,2026-11-24,${fields},3`), 'volume_basis_required', 2);
	invalid(
		() => parse(`${header},adjusted_close\nT,2026-11-24,${fields},3`),
		'adjusted_close_basis_required',
		2
	);
	invalid(
		() => parse(`${header}\nT,2026-11-25,${fields}\nt,2026-11-24,${fields}`),
		'unordered_session',
		3
	);
	invalid(
		() => parse(`${header}\nT,2026-11-24,${fields}\nt,2026-11-24,${fields}`),
		'duplicate_session',
		3
	);
	invalid(() => parse(`${header}\nT,2026-11-31,${fields}`), 'invalid_date', 2);
	invalid(() => parse(`${header}\nT,2026-11-28,${fields}`), 'closed_session', 2);
	invalid(() => parse(`${header}\nT,2024-11-25,${fields}`), 'calendar_unavailable', 2);
	invalid(() => parse(`${header}\nT,2026-11-24,10,8,9,11`), 'invalid_ohlc', 2);
});

test('uses actual US early close and rejects over-limit input and invalid UTF-8', () => {
	const usa = { ...metadata, market: 'US', mic: 'XNAS' };
	const text = `${header}\nT,2026-11-27,${fields}`;
	invalid(() => parse(text, usa, Date.parse('2026-11-27T17:59:59Z')), 'session_open', 2);
	assert.equal(parse(text, usa, Date.parse('2026-11-27T18:00:00Z')).rowCount, 1);
	invalid(
		() => parseOwnerCsv(new Uint8Array(CSV_PRICE_LIMITS.fileBytes + 1), metadata, now),
		'file_too_large'
	);
	invalid(() => parseOwnerCsv(Uint8Array.of(255), metadata, now), 'invalid_utf8');
	invalid(
		() => parse(`${header}\n${'A'.repeat(CSV_PRICE_LIMITS.cellBytes + 1)},2026-11-24,${fields}`),
		'cell_too_large',
		2
	);
	invalid(() => parse(`${header}\n"T"x,2026-11-24,${fields}`), 'invalid_quoting', 2);
});

test('enforces inclusive limits for columns, records, distinct symbols and symbol history', () => {
	const row = `T,2026-11-24,${fields}`;
	const wide = new Array(CSV_PRICE_LIMITS.columns + 1).fill('x').join(',');
	invalid(() => parse(`${header}\n${wide}`), 'too_many_columns', 2);
	const repeated = new Array(CSV_PRICE_LIMITS.rows + 1).fill(row).join('\n');
	invalid(() => parse(`${header}\n${repeated}`), 'too_many_rows', CSV_PRICE_LIMITS.rows + 2);

	const symbols = Array.from(
		{ length: CSV_PRICE_LIMITS.symbols },
		(_, index) => `T${index},2026-11-24,${fields}`
	);
	const roster = `${header}\n${symbols.join('\n')}`;
	assert.equal(parse(roster).groups.length, CSV_PRICE_LIMITS.symbols);
	invalid(() => parse(`${roster}\n${row}`), 'too_many_symbols', CSV_PRICE_LIMITS.symbols + 2);

	const sessions = exchangeSessions('JP', '2025-01-01', '2026-11-24')!;
	const rows = sessions
		.slice(0, CSV_PRICE_LIMITS.rowsPerSymbol)
		.map(({ date }) => `T,${date},${fields}`);
	const history = `${header}\n${rows.join('\n')}`;
	assert.equal(parse(history).rowCount, CSV_PRICE_LIMITS.rowsPerSymbol);
	const extra = `T,${sessions[CSV_PRICE_LIMITS.rowsPerSymbol].date},${fields}`;
	invalid(
		() => parse(`${history}\n${extra}`),
		'too_many_symbol_rows',
		CSV_PRICE_LIMITS.rowsPerSymbol + 2
	);
});
