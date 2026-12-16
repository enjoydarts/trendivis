import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import { topixId } from '../market-topix-readiness.ts';
import { readJpInsightsSnapshot } from './jp-snapshot.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';

export async function publishLatestJpInsights(
	db: D1Database,
	history: R2Bucket,
	calendarYears?: ExchangeCalendarYears
): Promise<boolean> {
	const store = new InsightsSnapshotStore(db, history);
	const latest = await store.getLatestSummary('JP');
	const archive = await db
		.prepare(
			`SELECT session_date AS session FROM market_jquants_completed_scans
			 ORDER BY session_date DESC, completed_at DESC LIMIT 1`
		)
		.first<{ session: string }>();
	if (!archive || (latest?.session && latest.session > archive.session)) return false;
	const start = new Date(Date.parse(`${archive.session}T00:00:00Z`) - 55 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const window = exchangeSessions('JP', start, archive.session, calendarYears)?.slice(-30);
	const previous = window?.at(-2)?.date ?? archive.session;
	// TOPIX arrives independently. Once both index closes are available, a newer
	// observation can advance the publication cutoff even when the scans did not change.
	const cutoff = await db
		.prepare(
			`SELECT max(stock_cutoff, COALESCE(topix_cutoff, stock_cutoff)) AS completedAt
			FROM (
				SELECT (SELECT max(completed_at) FROM market_jquants_completed_scans
					WHERE session_date BETWEEN ?1 AND ?2) AS stock_cutoff,
				(SELECT max(max(o.available_at, j.observed_at))
					FROM market_bar_observations o
					JOIN market_import_jobs j ON j.job_order=o.job_order
					WHERE o.instrument_id=?3 AND o.session IN (?2, ?4)
					HAVING COUNT(DISTINCT o.session)=2) AS topix_cutoff
			)`
		)
		.bind(window?.[0]?.date ?? archive.session, archive.session, topixId, previous)
		.first<{ completedAt: string | null }>();
	if (
		!cutoff?.completedAt ||
		(latest?.session === archive.session &&
			latest.cutoff &&
			Date.parse(latest.cutoff) >= Date.parse(cutoff.completedAt))
	)
		return false;
	const snapshot = await readJpInsightsSnapshot(db, history, archive.session, {
		historyCutoff: new Date(cutoff.completedAt).toISOString(),
		calendarYears
	});
	return (await store.publish(snapshot, calendarYears)).isLatest;
}
