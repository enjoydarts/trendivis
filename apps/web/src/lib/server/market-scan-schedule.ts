import type { Market } from '@trendivis/contracts';
import { exchangeCalendarCoverage, exchangeSessions, marketConfig } from '@trendivis/providers';

const day = 86_400_000;
const hour = 3_600_000;

export function scheduledScanDate(market: Market, scheduledAt: number): string | null {
	if (!Number.isFinite(scheduledAt)) return null;
	const format = new Intl.DateTimeFormat('en-CA', {
		timeZone: marketConfig[market].timezone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	});
	const parts = format.formatToParts(scheduledAt);
	const year = parts.find(({ type }) => type === 'year')?.value;
	const month = parts.find(({ type }) => type === 'month')?.value;
	const date = parts.find(({ type }) => type === 'day')?.value;
	const latest = `${year}-${month}-${date}`;
	const coverage = exchangeCalendarCoverage(market);
	if (latest < coverage.from || latest > coverage.to) return null;
	const lookback = new Date(Date.parse(latest) - 14 * day).toISOString().slice(0, 10);
	const from = lookback >= coverage.from ? lookback : coverage.from;
	const sessions = exchangeSessions(market, from, latest);
	// A shared US run can contain EODHD indices, which may only arrive the next morning.
	const deliveryDelay = (market === 'JP' ? 1.5 : 18) * hour;
	return (
		sessions?.findLast(({ closesAt }) => Date.parse(closesAt) + deliveryDelay <= scheduledAt)
			?.date ?? null
	);
}
