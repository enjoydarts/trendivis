import { parseCsvRecords } from './csv.ts';
import { isProviderSession } from './live-http.ts';

export const JQUANTS_BACKFILL_CALENDAR_LIMITS = { fileBytes: 128 * 1024, days: 4096 } as const;
export type JquantsBackfillProfile = 'free' | 'light';

export interface JquantsBackfillDateRange {
	from: string;
	to: string;
}

export interface JquantsBackfillCalendarEvidence extends JquantsBackfillDateRange {
	source: 'jquants-calendar-csv';
	digest: string;
	inputSha256: string;
	sessions: string[];
	halfDays: string[];
}

type CalendarErrorCode =
	| 'invalid_backfill_range'
	| 'backfill_range_outside_entitlement'
	| 'calendar_unavailable'
	| 'calendar_too_large'
	| 'invalid_calendar_utf8'
	| 'invalid_calendar_header'
	| 'invalid_calendar_row'
	| 'calendar_gap';

export class JquantsBackfillCalendarError extends Error {
	readonly code: CalendarErrorCode;
	readonly status: 400 | 413 | 422;
	readonly line: number | null;

	constructor(code: CalendarErrorCode, status: 400 | 413 | 422 = 422, line: number | null = null) {
		super(code);
		this.name = 'JquantsBackfillCalendarError';
		this.code = code;
		this.status = status;
		this.line = line;
	}
}

interface EntitlementInput {
	profile: JquantsBackfillProfile;
	now: number;
	latestReady: string;
}

const dayMs = 86_400_000;
const japanOffsetMs = 9 * 60 * 60 * 1000;
const freeDelayDays = 84;
const limitedDays = JQUANTS_BACKFILL_CALENDAR_LIMITS.days;
const holidayDivisions = new Set(['0', '1', '2', '3']);
const calendarHeaders = new Set(['HolDiv', 'HolidayDivision']);
const encoder = new TextEncoder();

function dateOf(time: number) {
	return new Date(time).toISOString().slice(0, 10);
}

function subtractYears(time: number, years: number) {
	const date = new Date(time);
	const month = date.getUTCMonth();
	date.setUTCFullYear(date.getUTCFullYear() - years);
	if (date.getUTCMonth() !== month) date.setUTCDate(0);
	return date.getTime();
}

function assertDateRange({ from, to }: JquantsBackfillDateRange) {
	if (!isProviderSession(from) || !isProviderSession(to) || from > to)
		throw new JquantsBackfillCalendarError('invalid_backfill_range', 400);
}

export function jquantsBackfillEligibleRange({
	profile,
	now,
	latestReady
}: EntitlementInput): JquantsBackfillDateRange {
	if (profile !== 'free' && profile !== 'light')
		throw new JquantsBackfillCalendarError('invalid_backfill_range', 400);
	const japanTime = now + japanOffsetMs;
	if (!Number.isFinite(new Date(japanTime).getTime()) || !isProviderSession(latestReady))
		throw new JquantsBackfillCalendarError('calendar_unavailable');
	const today = Math.floor(japanTime / dayMs) * dayMs;
	const latest = Date.parse(latestReady);
	if (latest > today) throw new JquantsBackfillCalendarError('calendar_unavailable');
	const entitledThrough = profile === 'free' ? today - freeDelayDays * dayMs : today;
	const earliest = subtractYears(entitledThrough, profile === 'free' ? 2 : 5);
	const through = Math.min(entitledThrough, latest - dayMs);
	if (through < earliest) throw new JquantsBackfillCalendarError('calendar_unavailable');
	return { from: dateOf(earliest), to: dateOf(through) };
}

export function validateJquantsBackfillRange(
	input: EntitlementInput & JquantsBackfillDateRange
): JquantsBackfillDateRange {
	const { from, to } = input;
	assertDateRange(input);
	const eligible = jquantsBackfillEligibleRange(input);
	if (from < eligible.from || to > eligible.to)
		throw new JquantsBackfillCalendarError('backfill_range_outside_entitlement');
	return { from, to };
}

async function hashBytes(bytes: Uint8Array<ArrayBuffer>) {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Accept J-Quants date/division columns: Date and V2 HolDiv (legacy HolidayDivision).
 * The digest records the selected civil dates and their divisions. The raw hash binds the upload.
 */
export async function parseJquantsBackfillCalendarCsv(
	bytes: Uint8Array,
	range: JquantsBackfillDateRange
): Promise<JquantsBackfillCalendarEvidence> {
	assertDateRange(range);
	const { from, to } = range;
	const first = Date.parse(from);
	const last = Date.parse(to);
	if (
		bytes.byteLength > JQUANTS_BACKFILL_CALENDAR_LIMITS.fileBytes ||
		(last - first) / dayMs >= limitedDays
	)
		throw new JquantsBackfillCalendarError('calendar_too_large', 413);

	let decoded: string;
	try {
		decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw new JquantsBackfillCalendarError('invalid_calendar_utf8', 400);
	}
	const [header, ...records] = parseCsvRecords(decoded, {
		records: limitedDays + 1,
		columns: 2,
		cellBytes: 32,
		error(code, line) {
			if (code === 'too_many_rows' || code === 'cell_too_large')
				throw new JquantsBackfillCalendarError('calendar_too_large', 413, line);
			throw new JquantsBackfillCalendarError(
				line === 1 ? 'invalid_calendar_header' : 'invalid_calendar_row',
				422,
				line
			);
		}
	});
	if (
		header?.fields.length !== 2 ||
		header.fields[0] !== 'Date' ||
		!calendarHeaders.has(header.fields[1])
	)
		throw new JquantsBackfillCalendarError('invalid_calendar_header', 422, header?.line);

	const byDate = new Map<string, string>();
	for (const {
		line,
		fields: [date, division, ...extra]
	} of records) {
		if (
			!isProviderSession(date) ||
			!holidayDivisions.has(division) ||
			extra.length ||
			byDate.has(date)
		)
			throw new JquantsBackfillCalendarError('invalid_calendar_row', 422, line);
		byDate.set(date, division);
	}
	const canonical: [string, string][] = [];
	const sessions: string[] = [];
	const halfDays: string[] = [];
	for (let time = first; time <= last; time += dayMs) {
		const date = dateOf(time);
		const division = byDate.get(date);
		if (division === undefined) throw new JquantsBackfillCalendarError('calendar_gap');
		canonical.push([date, division]);
		if (division === '1' || division === '2') sessions.push(date);
		if (division === '2') halfDays.push(date);
	}
	const source = 'jquants-calendar-csv';
	const [digest, inputSha256] = await Promise.all([
		hashBytes(encoder.encode(JSON.stringify([source, 1, from, to, canonical]))),
		hashBytes(new Uint8Array(bytes))
	]);
	return { source, from, to, digest, inputSha256, sessions, halfDays };
}
