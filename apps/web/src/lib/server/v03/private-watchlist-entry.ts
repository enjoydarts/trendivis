import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';

const scheduleDays = 120 * 24 * 60 * 60 * 1000;

export function privateWatchlistEntrySchedule(
	{ eventDate, observedAt }: { eventDate: string; observedAt: string | null },
	publishedAt: string
) {
	const known = Math.max(Date.parse(observedAt ?? ''), Date.parse(publishedAt));
	const { from, to } = exchangeCalendarCoverage('JP');
	const lastNeeded = Number.isFinite(known)
		? new Date(known + scheduleDays).toISOString().slice(0, 10)
		: from;
	const calendar = exchangeSessions('JP', eventDate, lastNeeded < to ? lastNeeded : to) ?? [];
	const entry = calendar.findIndex(
		(day) => day.date > eventDate && Date.parse(day.opensAt ?? '') > known
	);
	return { calendar, entry, coverage: `${from}/${to}` };
}
