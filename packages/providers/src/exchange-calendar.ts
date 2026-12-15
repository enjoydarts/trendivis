import type { Market, Session } from '@trendivis/contracts';
import { isTradingMonthBoundary, marketConfig } from './calendar.ts';
import { isProviderSession } from './live-http.ts';

export interface ExchangeCalendarYear {
	year: number;
	/** Complete authoritative holiday list for this market year. */
	holidays: readonly string[];
	/** Complete authoritative early-close map, keyed by ISO date and valued as local HH:MM. */
	earlyCloses: Readonly<Record<string, string>>;
}

export type ExchangeCalendarYears = Partial<Record<Market, readonly ExchangeCalendarYear[]>>;

const coverage = {
	US: { from: '2025-01-01', to: '2027-12-31' },
	JP: { from: '2025-01-01', to: '2027-12-31' }
} as const;

// Published cash-equity schedules, checked in December 2026. Weekends are handled separately.
// NYSE, 2025: https://ir.theice.com/press/news-details/2023/NYSE-Group-Announces-2024-2025-and-2026-Holiday-and-Early-Closings-Calendar/default.aspx
// NYSE, 2026–2027: https://www.nyse.com/trade/hours-calendars
// Nasdaq, 2025: https://www.nasdaq.com/articles/everything-you-need-know-about-stock-market-schedule
// Nasdaq, 2026: https://www.nasdaq.com/market-activity/stock-market-holiday-schedule
// Nasdaq, 2027: https://www.nasdaq.com/docs/2027-trading-calendar
// JPX, 2025: https://www.jpx.co.jp/english/equities/trading/domestic/01.html and
// https://www.jpx.co.jp/english/rules-participants/rules/revise/sjcobq000001umei-att/TrackedChanges.pdf
// JPX, 2025 cash session counts: https://www.jpx.co.jp/markets/statistics-equities/monthly/t13vrt000000h2iz-att/01_sokatu2512.pdf
// JPX, 2026–2027: https://www.jpx.co.jp/english/corporate/about-jpx/calendar/
const closures: Record<Market, ReadonlySet<string>> = {
	US: new Set([
		'2025-01-01',
		'2025-01-09', // National Day of Mourning, per NYSE and Nasdaq closure notices.
		'2025-01-20',
		'2025-02-17',
		'2025-04-18',
		'2025-05-26',
		'2025-06-19',
		'2025-07-04',
		'2025-09-01',
		'2025-11-27',
		'2025-12-25',
		'2026-01-01',
		'2026-01-19',
		'2026-02-16',
		'2026-04-03',
		'2026-05-25',
		'2026-06-19',
		'2026-07-03',
		'2026-09-07',
		'2026-11-26',
		'2026-12-25',
		'2027-01-01',
		'2027-01-18',
		'2027-02-15',
		'2027-03-26',
		'2027-05-31',
		'2027-06-18',
		'2027-07-05',
		'2027-09-06',
		'2027-11-25',
		'2027-12-24'
	]),
	JP: new Set([
		'2025-01-01',
		'2025-01-02',
		'2025-01-03',
		'2025-01-13',
		'2025-02-11',
		'2025-02-24',
		'2025-03-20',
		'2025-04-29',
		'2025-05-05',
		'2025-05-06',
		'2025-07-21',
		'2025-08-11',
		'2025-09-15',
		'2025-09-23',
		'2025-10-13',
		'2025-11-03',
		'2025-11-24',
		'2025-12-31',
		'2026-01-01',
		'2026-01-02',
		'2026-01-12',
		'2026-02-11',
		'2026-02-23',
		'2026-03-20',
		'2026-04-29',
		'2026-05-04',
		'2026-05-05',
		'2026-05-06',
		'2026-07-20',
		'2026-08-11',
		'2026-09-21',
		'2026-09-22',
		'2026-09-23',
		'2026-10-12',
		'2026-11-03',
		'2026-11-23',
		'2026-12-31',
		'2027-01-01',
		'2027-01-11',
		'2027-02-11',
		'2027-02-23',
		'2027-03-22',
		'2027-04-29',
		'2027-05-03',
		'2027-05-04',
		'2027-05-05',
		'2027-07-19',
		'2027-08-11',
		'2027-09-20',
		'2027-09-23',
		'2027-10-11',
		'2027-11-03',
		'2027-11-23',
		'2027-12-31'
	])
};

const usEarlyCloses = new Set([
	'2025-07-03',
	'2025-11-28',
	'2025-12-24',
	'2026-11-27',
	'2026-12-24',
	'2027-11-26'
]);

type YearCalendar = {
	holidays: ReadonlySet<string>;
	earlyCloses: ReadonlyMap<string, string>;
};

function validCalendarDate(value: string, year: number): boolean {
	return (
		/^\d{4}-\d{2}-\d{2}$/.test(value) &&
		value.startsWith(`${year}-`) &&
		Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
		new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
	);
}

function calendarOverrides(market: Market, years?: ExchangeCalendarYears) {
	const result = new Map<number, YearCalendar>();
	for (const entry of years?.[market] ?? []) {
		if (
			!Number.isInteger(entry.year) ||
			entry.year < 1000 ||
			entry.year > 9998 ||
			result.has(entry.year)
		)
			throw new RangeError('Invalid or duplicate exchange calendar year');
		const holidays = new Set<string>();
		for (const holiday of entry.holidays) {
			if (!validCalendarDate(holiday, entry.year) || holidays.has(holiday))
				throw new RangeError('Invalid or duplicate exchange holiday');
			holidays.add(holiday);
		}
		const earlyCloses = new Map<string, string>();
		for (const [date, close] of Object.entries(entry.earlyCloses)) {
			const weekday = validCalendarDate(date, entry.year)
				? new Date(`${date}T00:00:00Z`).getUTCDay()
				: 0;
			if (
				weekday < 1 ||
				weekday > 5 ||
				holidays.has(date) ||
				!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(close) ||
				close <= marketConfig[market].open ||
				close >= marketConfig[market].close
			)
				throw new RangeError('Invalid exchange early close');
			earlyCloses.set(date, close);
		}
		result.set(entry.year, { holidays, earlyCloses });
	}
	return result;
}

function resolvedCoverage(market: Market, overrides: ReadonlyMap<number, YearCalendar>) {
	let from: string = coverage[market].from;
	let to: string = coverage[market].to;
	for (;;) {
		const previous = Number(from.slice(0, 4)) - 1;
		if (!overrides.has(previous)) break;
		from = `${previous}-01-01`;
	}
	for (;;) {
		const next = Number(to.slice(0, 4)) + 1;
		if (!overrides.has(next)) break;
		to = `${next}-12-31`;
	}
	return { from, to };
}

function isExchangeDay(
	market: Market,
	date: Date,
	overrides: ReadonlyMap<number, YearCalendar>
): boolean {
	const weekday = date.getUTCDay();
	const dateKey = date.toISOString().slice(0, 10);
	const year = overrides.get(date.getUTCFullYear());
	return (
		weekday >= 1 &&
		weekday <= 5 &&
		!(year ? year.holidays.has(dateKey) : closures[market].has(dateKey))
	);
}

function isWeekBoundary(
	market: Market,
	date: Date,
	step: -1 | 1,
	overrides: ReadonlyMap<number, YearCalendar>
): boolean {
	// The first covered US week includes regular sessions on December 30 and 31, 2024.
	const other = new Date(date);
	for (let day = date.getUTCDay() + step; day >= 1 && day <= 5; day += step) {
		other.setUTCDate(other.getUTCDate() + step);
		if (isExchangeDay(market, other, overrides)) return false;
	}
	return true;
}

export function exchangeCalendarCoverage(
	market: Market,
	years?: ExchangeCalendarYears
): { from: string; to: string } {
	return resolvedCoverage(market, calendarOverrides(market, years));
}

/** Inclusive exchange-local dates. A null result means the complete range is unavailable. */
export function exchangeSessions(
	market: Market,
	from: string,
	to: string,
	years?: ExchangeCalendarYears
): Session[] | null {
	const overrides = calendarOverrides(market, years);
	const available = resolvedCoverage(market, overrides);
	if (
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to ||
		from < available.from ||
		to > available.to
	) {
		return null;
	}
	const config = marketConfig[market];
	const offsetFormat = new Intl.DateTimeFormat('en-US', {
		timeZone: config.timezone,
		timeZoneName: 'longOffset'
	});
	const sessions: Session[] = [];
	const end = new Date(to);
	const isTradingDay = (date: Date) => isExchangeDay(market, date, overrides);
	for (const date = new Date(from); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
		if (!isExchangeDay(market, date, overrides)) continue;
		const dateKey = date.toISOString().slice(0, 10);
		// New York offsets are constant during each trading day; Tokyo uses JST year-round.
		const noon = new Date(`${dateKey}T12:00:00Z`);
		const zone = offsetFormat.formatToParts(noon).find((part) => part.type === 'timeZoneName');
		const offset = zone?.value.replace('GMT', '');
		if (!offset) throw new Error('Exchange offset unavailable');
		const year = overrides.get(date.getUTCFullYear());
		const close = year
			? (year.earlyCloses.get(dateKey) ?? config.close)
			: market === 'US' && usEarlyCloses.has(dateKey)
				? '13:00'
				: config.close;
		sessions.push({
			date: dateKey,
			opensAt: new Date(`${dateKey}T${config.open}:00${offset}`).toISOString(),
			closesAt: new Date(`${dateKey}T${close}:00${offset}`).toISOString(),
			weekStart: isWeekBoundary(market, date, -1, overrides),
			weekEnd: isWeekBoundary(market, date, 1, overrides),
			monthStart: isTradingMonthBoundary(date, -1, isTradingDay),
			monthEnd: isTradingMonthBoundary(date, 1, isTradingDay)
		});
	}
	return sessions;
}
