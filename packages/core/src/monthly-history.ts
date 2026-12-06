import type { Bar, Session } from '../../contracts/src/index.ts';
import { priceDiscontinuity } from './history.ts';

/** Aggregate a chronological slice of the exchange schedule. */
export function monthlyHistory(
	bars: ReadonlyMap<string, Bar>,
	sessions: readonly Session[]
): (Bar | null)[] {
	const months = new Map<string, Session[]>();
	for (const session of sessions) {
		const key = session.date.slice(0, 7);
		const month = months.get(key) ?? [];
		month.push(session);
		months.set(key, month);
	}

	return [...months.values()].map((month, index) => {
		const firstSession = month[0];
		const lastSession = month.at(-1);
		if (!firstSession || !lastSession) return null;
		// A month at either edge of the schedule needs its missing boundary confirmed.
		const startsMonth = firstSession.monthStart ?? index > 0;
		const endsMonth = lastSession.monthEnd ?? index < months.size - 1;
		if (!startsMonth || !endsMonth) return null;

		const first = bars.get(firstSession.date);
		if (!first) return null;
		let last = first;
		let high = first.high;
		let low = first.low;
		let volume = first.volume;
		let availableAt = lastSession.closesAt;
		if (Date.parse(first.availableAt) > Date.parse(availableAt)) availableAt = first.availableAt;

		for (const { date } of month.slice(1)) {
			const current = bars.get(date);
			if (!current || priceDiscontinuity(last, current)) return null;
			high = Math.max(high, current.high);
			low = Math.min(low, current.low);
			volume = volume === null || current.volume === null ? null : volume + current.volume;
			if (Date.parse(current.availableAt) > Date.parse(availableAt)) {
				availableAt = current.availableAt;
			}
			last = current;
		}

		return {
			session: last.session,
			open: first.open,
			high,
			low,
			close: last.close,
			volume,
			adjustedClose: last.adjustedClose,
			availableAt,
			basis: first.basis,
			revision: last.revision
		};
	});
}
