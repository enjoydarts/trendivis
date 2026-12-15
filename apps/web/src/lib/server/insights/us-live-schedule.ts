import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';

export const usLiveCron = '*/15 * * * *';
const interval = 15 * 60_000;
const easternDate = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'America/New_York',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
});

export function usLiveSlot(at: number, calendarYears?: ExchangeCalendarYears) {
	if (!Number.isFinite(at)) return null;
	const parts = easternDate.formatToParts(at);
	const part = (type: string) => parts.find((value) => value.type === type)?.value;
	const date = `${part('year')}-${part('month')}-${part('day')}`;
	const session = exchangeSessions('US', date, date, calendarYears)?.[0];
	if (!session?.opensAt) return null;
	const opensAt = Date.parse(session.opensAt);
	const closesAt = Date.parse(session.closesAt);
	if (at < opensAt + interval || at > closesAt) return null;
	const slot = opensAt + Math.floor((at - opensAt) / interval) * interval;
	return { session: session.date, slot, opensAt, closesAt };
}
