import type { Market, Session } from '@trendivis/contracts';
import { isTradingMonthBoundary, marketConfig } from './calendar.ts';
import { isProviderSession } from './live-http.ts';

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

function isExchangeDay(market: Market, date: Date): boolean {
	const weekday = date.getUTCDay();
	return weekday >= 1 && weekday <= 5 && !closures[market].has(date.toISOString().slice(0, 10));
}

function isWeekBoundary(market: Market, date: Date, step: -1 | 1): boolean {
	// The first covered US week includes regular sessions on December 30 and 31, 2024.
	const other = new Date(date);
	for (let day = date.getUTCDay() + step; day >= 1 && day <= 5; day += step) {
		other.setUTCDate(other.getUTCDate() + step);
		if (isExchangeDay(market, other)) return false;
	}
	return true;
}

export function exchangeCalendarCoverage(market: Market): { from: string; to: string } {
	return { ...coverage[market] };
}

/** Inclusive exchange-local dates. A null result means the complete range is unavailable. */
export function exchangeSessions(market: Market, from: string, to: string): Session[] | null {
	if (
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to ||
		from < coverage[market].from ||
		to > coverage[market].to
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
	const isTradingDay = (date: Date) => isExchangeDay(market, date);
	for (const date = new Date(from); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
		if (!isExchangeDay(market, date)) continue;
		const dateKey = date.toISOString().slice(0, 10);
		// New York offsets are constant during each trading day; Tokyo uses JST year-round.
		const noon = new Date(`${dateKey}T12:00:00Z`);
		const zone = offsetFormat.formatToParts(noon).find((part) => part.type === 'timeZoneName');
		const offset = zone?.value.replace('GMT', '');
		if (!offset) throw new Error('Exchange offset unavailable');
		const close = market === 'US' && usEarlyCloses.has(dateKey) ? '13:00' : config.close;
		sessions.push({
			date: dateKey,
			opensAt: new Date(`${dateKey}T${config.open}:00${offset}`).toISOString(),
			closesAt: new Date(`${dateKey}T${close}:00${offset}`).toISOString(),
			weekStart: isWeekBoundary(market, date, -1),
			weekEnd: isWeekBoundary(market, date, 1),
			monthStart: isTradingMonthBoundary(date, -1, isTradingDay),
			monthEnd: isTradingMonthBoundary(date, 1, isTradingDay)
		});
	}
	return sessions;
}
