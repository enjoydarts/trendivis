import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import { MarketImportStore } from '../market-import-store.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';
import { readUsBenchmark } from './us-benchmark.ts';
import { buildUsInsightsSnapshot } from './us-snapshot.ts';
import { UsUniverseStore, type UsUniverseRecentRow } from './us-universe-store.ts';

type Candidate = { symbol: string; securityId: string; latest: string; current: boolean };

function prefer(candidate: Candidate, previous: Candidate) {
	if (candidate.current !== previous.current) return candidate.current;
	if (candidate.latest !== previous.latest) return candidate.latest > previous.latest;
	return candidate.symbol.localeCompare(previous.symbol, 'en') < 0;
}

function rank(row: UsUniverseRecentRow, session: string): Candidate {
	const latest = row.bars.reduce(
		(last, bar) => (bar.close !== null && bar.date > last ? bar.date : last),
		''
	);
	const current =
		row.hasData &&
		row.bars.some(({ date, close }) => date === session && close !== null && close > 0);
	return { symbol: row.symbol, securityId: row.securityId, latest, current };
}

/** Resolve duplicate aliases using the saved target-session price first. */
export function uniqueUsUniverseRows(rows: UsUniverseRecentRow[], session: string) {
	const bySecurity = new Map<string, { candidate: Candidate; row: UsUniverseRecentRow }>();
	for (const row of rows) {
		const candidate = rank(row, session);
		const previous = bySecurity.get(row.securityId);
		if (!previous || prefer(candidate, previous.candidate))
			bySecurity.set(row.securityId, { candidate, row });
	}
	return [...bySecurity.values()]
		.map(({ row }) => row)
		.sort((a, b) => a.securityId.localeCompare(b.securityId, 'en'));
}

export async function publishCompletedUsUniverse(
	db: D1Database,
	history: R2Bucket,
	session: string,
	calendarYears?: ExchangeCalendarYears
) {
	const archive = new UsUniverseStore(db, history);
	const job = await archive.getJob(session);
	if (!job || job.status !== 'complete' || !job.completedAt) return false;
	const snapshots = new InsightsSnapshotStore(db, history);
	const latest = await snapshots.getLatestSummary('US');
	if (latest && latest.session > session) return false;
	const alreadyPublished = latest?.session === session && latest.scope === 'full';
	if (alreadyPublished && latest.benchmark?.change != null) return false;
	const { benchmark, observedAt } = await readUsBenchmark(
		new MarketImportStore(db, history),
		session,
		calendarYears
	);
	if (alreadyPublished && benchmark.change === null) return false;
	const benchmarkTime = observedAt === null ? 0 : Date.parse(observedAt);
	const previousCutoff = alreadyPublished ? Date.parse(latest.cutoff) + 1 : 0;
	const cutoff = new Date(
		Math.max(job.completedAt, benchmarkTime || 0, previousCutoff)
	).toISOString();

	const start = new Date(Date.parse(`${session}T00:00:00Z`) - 120 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const schedule = exchangeSessions('US', start, session, calendarYears)?.slice(-65);
	if (!schedule?.length || schedule.at(-1)?.date !== session)
		throw new Error('US universe publication requires an exchange trading day');
	const historyFrom = schedule[0]!.date;
	const included = new Set(schedule.map(({ date }) => date));
	if (job.completeCount !== job.expectedCount)
		throw new Error('US universe publication requires the complete frozen roster');

	const bySecurity = new Map<
		string,
		{
			candidate: Candidate;
			name: string;
			venue: UsUniverseRecentRow['venue'];
			high52Week: number | null;
			bars: [string, number | null, number | null][];
			splits: UsUniverseRecentRow['splits'];
		}
	>();
	let afterSymbol: string | null = null;
	for (;;) {
		const rows = await archive.listRecentRows(session, afterSymbol, 200, 'stock');
		for (const row of rows) {
			const candidate = rank(row, session);
			const previous = bySecurity.get(row.securityId);
			if (previous && !prefer(candidate, previous.candidate)) continue;
			bySecurity.set(row.securityId, {
				candidate,
				name: row.name,
				venue: row.venue,
				high52Week: row.high52Week ?? null,
				bars: row.bars
					.filter(({ date }) => included.has(date))
					.map(({ date, close, volume }) => [date, close, volume]),
				splits: row.splits.filter(({ session: splitDate }) => included.has(splitDate))
			});
		}
		if (rows.length < 200) break;
		afterSymbol = rows.at(-1)!.symbol;
	}
	const selected = [...bySecurity.values()].sort((a, b) =>
		a.candidate.securityId.localeCompare(b.candidate.securityId, 'en')
	);
	const listings = selected.map(
		({ candidate: { symbol, securityId }, name, venue, high52Week }) => ({
			symbol,
			name,
			venue,
			securityId,
			high52Week,
			currency: 'USD',
			product: 'common_stock'
		})
	);
	const prices = selected.map(({ candidate: { securityId }, bars, splits }) => ({
		securityId,
		bars,
		splitsFrom: historyFrom,
		splits
	}));
	const fx = await archive.getFx(session);
	const snapshot = await buildUsInsightsSnapshot(
		{
			version: 1,
			session,
			historyFrom,
			cutoff,
			listings,
			prices,
			fx: fx ? { pair: 'USDJPY', ...fx } : null
		},
		Date.now(),
		{ scope: 'full', calendarYears, benchmark }
	);
	return (await snapshots.publish(snapshot, calendarYears)).isLatest;
}
