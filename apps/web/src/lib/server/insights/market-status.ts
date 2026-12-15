import type { InsightsMarket } from '@trendivis/contracts';
import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';

type SessionState = 'trading' | 'closed' | 'waiting' | 'delayed' | 'complete' | 'unknown';

export function insightsMarketStatus(
	market: InsightsMarket,
	publishedSession: string | null,
	now = Date.now(),
	calendarYears?: ExchangeCalendarYears
): { sessionState: SessionState; expectedSession: string | null } {
	const timeZone = market === 'JP' ? 'Asia/Tokyo' : 'America/New_York';
	const local = new Intl.DateTimeFormat('en-CA', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).formatToParts(now);
	const part = (type: string) => local.find((item) => item.type === type)?.value;
	const today = `${part('year')}-${part('month')}-${part('day')}`;
	const from = new Date(Date.parse(today) - 10 * 86_400_000).toISOString().slice(0, 10);
	const sessions = exchangeSessions(market, from, today, calendarYears);
	if (!sessions) return { sessionState: 'unknown', expectedSession: null };
	const dueAt = (closesAt: string) => Date.parse(closesAt) + (market === 'JP' ? 570 : 30) * 60_000;
	const expectedSession = sessions.findLast(({ closesAt }) => dueAt(closesAt) <= now)?.date ?? null;
	const current = sessions.at(-1);
	const tradingDay = current?.date === today;
	let sessionState: SessionState;
	if (publishedSession && expectedSession && publishedSession < expectedSession)
		sessionState = 'delayed';
	else if (!tradingDay) sessionState = 'closed';
	else if (!current.opensAt) sessionState = 'unknown';
	else if (now < Date.parse(current.opensAt)) sessionState = 'closed';
	else if (now < Date.parse(current.closesAt)) sessionState = 'trading';
	else if (publishedSession !== today && now < dueAt(current.closesAt)) sessionState = 'waiting';
	else sessionState = 'complete';
	return { sessionState, expectedSession };
}
