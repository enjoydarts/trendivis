import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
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
	const cutoff = await db
		.prepare(
			`SELECT max(completed_at) AS completedAt
		FROM market_jquants_completed_scans WHERE session_date BETWEEN ? AND ?`
		)
		.bind(window?.[0]?.date ?? archive.session, archive.session)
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
