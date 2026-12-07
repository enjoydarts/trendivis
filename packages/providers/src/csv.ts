import type { Bar, Instrument, PriceBasis, Session } from '@trendivis/contracts';

const requiredFields = ['symbol', 'date', 'open', 'high', 'low', 'close'];
const supportedFields = new Set([...requiredFields, 'volume', 'adjusted_close']);

export interface CsvMetadata {
	basis: PriceBasis;
	revision: string;
}

interface CsvRecordLimits {
	records: number;
	columns: number;
	cellBytes: number;
	error(
		code: 'invalid_quoting' | 'too_many_rows' | 'too_many_columns' | 'cell_too_large',
		line: number
	): never;
}

export function parseCsvRecords(csv: string, limits?: CsvRecordLimits) {
	const encoder = new TextEncoder();
	const rows: { line: number; fields: string[] }[] = [];
	let line = 1;
	let rowLine = 1;
	let row: string[] = [];
	let value = '';
	let state: 'field' | 'quoted' | 'after-quote' = 'field';
	function pushField() {
		if (
			limits &&
			(value.length > limits.cellBytes || encoder.encode(value).length > limits.cellBytes)
		)
			limits.error('cell_too_large', rowLine);
		if (limits && row.length === limits.columns) limits.error('too_many_columns', rowLine);
		row.push(value);
	}

	function pushRow() {
		if (limits && rows.length === limits.records) limits.error('too_many_rows', rowLine);
		rows.push({ line: rowLine, fields: row });
	}

	for (let index = 0; index < csv.length; index += 1) {
		const character = csv[index];
		if (state === 'quoted') {
			if (character === '"' && csv[index + 1] === '"') {
				value += '"';
				index += 1;
			} else if (character === '"') {
				state = 'after-quote';
			} else {
				value += character;
				if (character === '\n' || (character === '\r' && csv[index + 1] !== '\n')) line++;
			}
			continue;
		}
		if (character === ',' || character === '\r' || character === '\n') {
			pushField();
			value = '';
			state = 'field';
			if (character !== ',') {
				if (character === '\r' && csv[index + 1] === '\n') index += 1;
				if (row.length !== 1 || row[0] !== '') pushRow();
				row = [];
				rowLine = ++line;
			}
		} else if (character === '"' && state === 'field' && value === '') {
			state = 'quoted';
		} else if (character === '"' || state === 'after-quote') {
			if (limits) limits.error('invalid_quoting', rowLine);
			throw new Error('Invalid fixture CSV quoting');
		} else {
			value += character;
		}
	}
	if (state === 'quoted') {
		if (limits) limits.error('invalid_quoting', rowLine);
		throw new Error('Unterminated fixture CSV field');
	}
	if (row.length > 0 || value !== '' || state === 'after-quote') {
		pushField();
		pushRow();
	}
	return rows;
}

function numberField(text: string): number {
	if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
		throw new Error('Invalid numeric fixture value');
	}
	const value = Number(text);
	if (!Number.isFinite(value)) throw new Error('Non-finite fixture value');
	return value;
}

function optionalNumber(text: string | undefined): number | null {
	return text === undefined || text === '' ? null : numberField(text);
}

export function validateBar(
	bar: Pick<Bar, 'open' | 'high' | 'low' | 'close' | 'volume' | 'adjustedClose'>
) {
	if (
		![bar.open, bar.high, bar.low, bar.close].every(
			(value) => Number.isFinite(value) && value > 0
		) ||
		bar.high < Math.max(bar.open, bar.close) ||
		bar.low > Math.min(bar.open, bar.close) ||
		(bar.volume !== null && (!Number.isFinite(bar.volume) || bar.volume < 0)) ||
		(bar.adjustedClose !== null && (!Number.isFinite(bar.adjustedClose) || bar.adjustedClose <= 0))
	) {
		throw new Error('Invalid fixture OHLCV');
	}
}

export function parseFixtureCsv(
	csv: string,
	instruments: readonly Instrument[],
	calendar: readonly Session[],
	metadata: CsvMetadata
): Map<string, Bar[]> {
	const text = csv.replace(/^\uFEFF/, '');
	if (new TextEncoder().encode(text).length > 2_000_000)
		throw new Error('Fixture CSV is too large');
	const [header, ...rows] = parseCsvRecords(text);
	const fields = header?.fields;
	if (
		!fields ||
		new Set(fields).size !== fields.length ||
		!requiredFields.every((name) => fields.includes(name)) ||
		!fields.every((name) => supportedFields.has(name))
	) {
		throw new Error('Invalid fixture CSV header');
	}
	const sessions = new Map(calendar.map((session) => [session.date, session]));
	const symbols = new Map(instruments.map((instrument) => [instrument.symbol, instrument.id]));
	const index = new Map(fields.map((name, position) => [name, position]));
	const result = new Map(instruments.map((instrument) => [instrument.id, [] as Bar[]]));
	for (const { fields: row } of rows) {
		if (row.length !== fields.length) throw new Error('Invalid fixture CSV row width');
		const field = (name: string) => row[index.get(name) ?? -1];
		const instrumentId = symbols.get(field('symbol'));
		const available = sessions.get(field('date'));
		const history = instrumentId && result.get(instrumentId);
		if (!history || !available) throw new Error('Unknown fixture instrument or closed session');
		const previous = history.at(-1);
		if (previous && previous.session >= available.date)
			throw new Error('Duplicate or unordered fixture session');
		const bar: Bar = {
			session: available.date,
			availableAt: available.closesAt,
			open: numberField(field('open')),
			high: numberField(field('high')),
			low: numberField(field('low')),
			close: numberField(field('close')),
			volume: optionalNumber(field('volume')),
			adjustedClose: optionalNumber(field('adjusted_close')),
			...metadata
		};
		validateBar(bar);
		history.push(bar);
	}
	return result;
}
