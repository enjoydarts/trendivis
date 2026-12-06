import type { Market, Session } from '@trendivis/contracts';

export const marketConfig = {
	US: { timezone: 'America/New_York', currency: 'USD', mic: 'XNAS', open: '09:30', close: '16:00' },
	JP: { timezone: 'Asia/Tokyo', currency: 'JPY', mic: 'XTKS', open: '09:00', close: '15:30' }
} as const;

// Explicit holiday samples for the synthetic study. This is not a live exchange calendar.
const holidays: Record<Market, ReadonlySet<string>> = {
	US: new Set([
		'2025-01-01',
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
		'2026-05-25'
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
		'2026-05-06'
	])
};

function isSession(date: Date, market: Market): boolean {
	const weekday = date.getUTCDay();
	return weekday > 0 && weekday < 6 && !holidays[market].has(date.toISOString().slice(0, 10));
}

function isWeekBoundary(date: Date, market: Market, step: -1 | 1): boolean {
	const other = new Date(date);
	for (let day = date.getUTCDay() + step; day >= 1 && day <= 5; day += step) {
		other.setUTCDate(other.getUTCDate() + step);
		if (isSession(other, market)) return false;
	}
	return true;
}

export function isTradingMonthBoundary(
	date: Date,
	step: -1 | 1,
	isTradingDay: (date: Date) => boolean
): boolean {
	const month = date.getUTCMonth();
	const other = new Date(date);
	other.setUTCDate(other.getUTCDate() + step);
	while (other.getUTCMonth() === month) {
		if (isTradingDay(other)) return false;
		other.setUTCDate(other.getUTCDate() + step);
	}
	return true;
}

function generateCalendar(market: Market): Session[] {
	const config = marketConfig[market];
	const offset = new Intl.DateTimeFormat('en-US', {
		timeZone: config.timezone,
		timeZoneName: 'longOffset'
	});
	const calendar: Session[] = [];
	const date = new Date('2025-01-01T00:00:00Z');
	while (calendar.length < 355) {
		const dateKey = date.toISOString().slice(0, 10);
		if (isSession(date, market)) {
			const noon = new Date(date.getTime() + 12 * 3_600_000);
			const zone = offset.formatToParts(noon).find((part) => part.type === 'timeZoneName');
			const suffix = zone?.value.replace('GMT', '');
			if (!suffix) throw new Error('Fixture exchange offset unavailable');
			calendar.push({
				date: dateKey,
				opensAt: new Date(`${dateKey}T${config.open}:00${suffix}`).toISOString(),
				closesAt: new Date(`${dateKey}T${config.close}:00${suffix}`).toISOString(),
				weekStart: isWeekBoundary(date, market, -1),
				weekEnd: isWeekBoundary(date, market, 1)
			});
		}
		date.setUTCDate(date.getUTCDate() + 1);
	}
	return calendar;
}

const calendars = { US: generateCalendar('US'), JP: generateCalendar('JP') };

export const FIXTURE_CUTOFF = { US: calendars.US[277], JP: calendars.JP[277] };
export const FIXTURE_EVALUATION = { US: calendars.US[311], JP: calendars.JP[311] };

export function fixtureCalendar(market: Market, includeMonthBoundaries = false): Session[] {
	return calendars[market].map((session) => {
		if (!includeMonthBoundaries) return { ...session };
		const date = new Date(session.date);
		const isTradingDay = (candidate: Date) => isSession(candidate, market);
		return {
			...session,
			monthStart: isTradingMonthBoundary(date, -1, isTradingDay),
			monthEnd: isTradingMonthBoundary(date, 1, isTradingDay)
		};
	});
}
