import { isProviderSession } from './live-http.ts';
import { ProviderError, marketDataRequest } from './live-http.ts';

const origin = 'https://api.jquants.com';
const endpoint = '/v2/markets/calendar';
const paginationLimit = 20;
const holDivisions = new Set(['0', '1', '2', '3']);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

interface CalendarRow {
	Date: unknown;
	HolDiv: unknown;
}

interface CalendarResponse {
	data: unknown;
	pagination_key?: unknown;
}

function invalidRequest(message: string) {
	return new ProviderError('jquants', 'invalid_request', message);
}

function invalidResponse(message: string) {
	return new ProviderError('jquants', 'invalid_response', message);
}

function validYear(year: number) {
	return Number.isInteger(year) && year >= 2000 && year <= 9998;
}

function expectedDates(year: number) {
	const count = new Date(Date.UTC(year + 1, 0, 1)).getTime() - Date.UTC(year, 0, 1);
	const dates: string[] = [];
	for (let offset = 0; offset < count / 86_400_000; offset++) {
		dates.push(new Date(Date.UTC(year, 0, 1 + offset)).toISOString().slice(0, 10));
	}
	return dates;
}

/** Fetches and validates all calendar days for a year from J-Quants API V2. */
export async function fetchJquantsCalendarYear(
	year: number,
	apiKey: string,
	requestFetch: typeof fetch = globalThis.fetch
): Promise<{ holidays: string[]; earlyCloses: Record<string, string> }> {
	const key = apiKey.trim();
	if (!validYear(year)) throw invalidRequest('Use a valid calendar year');
	if (!/^[\x21-\x7e]+$/.test(key)) throw invalidRequest('A valid J-Quants API key is required');
	const request = marketDataRequest('jquants', origin, paginationLimit, requestFetch);
	const headers = { 'x-api-key': key };
	const from = `${year}-01-01`;
	const to = `${year}-12-31`;
	const expected = expectedDates(year);
	const rows: CalendarRow[] = [];
	const cursors = new Set<string>();
	let cursor: string | undefined;
	do {
		const url = new URL(endpoint, origin);
		url.searchParams.set('from', from);
		url.searchParams.set('to', to);
		if (cursor) url.searchParams.set('pagination_key', cursor);
		const response = await request(url, headers);
		if (!response || typeof response !== 'object' || Array.isArray(response))
			throw invalidResponse('Invalid J-Quants calendar response');
		const page = response as CalendarResponse;
		if (!Array.isArray(page.data)) throw invalidResponse('Invalid J-Quants calendar rows');
		if (rows.length + page.data.length > expected.length)
			throw invalidResponse('J-Quants calendar contains too many rows');
		rows.push(...(page.data as CalendarRow[]));
		if (page.pagination_key === undefined || page.pagination_key === '') {
			cursor = undefined;
		} else if (
			typeof page.pagination_key !== 'string' ||
			!page.pagination_key.trim() ||
			page.pagination_key.length > 4096 ||
			cursors.has(page.pagination_key) ||
			page.pagination_key === cursor
		) {
			throw invalidResponse('Invalid J-Quants calendar pagination key');
		} else {
			cursor = page.pagination_key;
			cursors.add(cursor);
		}
	} while (cursor !== undefined);

	if (rows.length !== expected.length) throw invalidResponse('Incomplete J-Quants calendar year');
	const holidays: string[] = [];
	const earlyCloses: Record<string, string> = {};
	for (const [index, row] of rows.entries()) {
		const date = row?.Date;
		const holDiv = row?.HolDiv;
		if (
			typeof date !== 'string' ||
			!datePattern.test(date) ||
			!isProviderSession(date) ||
			date !== expected[index] ||
			typeof holDiv !== 'string' ||
			!holDivisions.has(holDiv)
		) {
			throw invalidResponse('Invalid or incomplete J-Quants calendar date');
		}
		if (holDiv === '0' || holDiv === '3') holidays.push(date);
		if (holDiv === '2') {
			// JPX's official schedule abolished TSE half-day trading after 2009.
			// Before abolition the morning session closed at 11:00. Reject later half-days
			// because the API does not provide session hours to validate a changed schedule.
			if (year > 2009) throw invalidResponse('Unsupported future TSE half-day calendar entry');
			earlyCloses[date] = '11:00';
		}
	}
	return { holidays, earlyCloses };
}
