import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import { JQuantsBackfillStore } from '../market-jquants-backfill-store.ts';
import { scheduledScanDate } from '../market-scan-schedule.ts';

export type JpHistoryBootstrapResult =
	| { status: 'started'; runId: string }
	| { status: 'already_open'; runId: string }
	| { status: 'already_complete'; runId: string }
	| { status: 'not_ready' };

const day = 86_400_000;

/**
 * Starts one resumable live JP backfill for the year before the current daily target.
 * Existing paused/running owner backfills are left untouched. Call this only from
 * the opted-in owner workflow after daily collection has been scheduled.
 */
export async function ensureJpInsightsHistoryBootstrap(
	db: D1Database,
	now = Date.now(),
	calendarYears?: ExchangeCalendarYears
): Promise<JpHistoryBootstrapResult> {
	const dailyTarget = scheduledScanDate('JP', now, calendarYears);
	if (!dailyTarget) return { status: 'not_ready' };
	const earliest = new Date(Date.parse(`${dailyTarget}T00:00:00Z`) - 14 * day)
		.toISOString()
		.slice(0, 10);
	const priorSessions = exchangeSessions('JP', earliest, dailyTarget, calendarYears);
	const to = priorSessions?.findLast(({ date }) => date < dailyTarget)?.date;
	if (!to) return { status: 'not_ready' };
	const yearAgo = new Date(`${to}T00:00:00Z`);
	yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
	const from = yearAgo.toISOString().slice(0, 10);
	const store = new JQuantsBackfillStore(db, { now: () => now, calendarYears });
	const existing = await store.current('live');
	if (existing && ['paused', 'running'].includes(existing.status)) {
		return { status: 'already_open', runId: existing.runId };
	}
	const initialized = await db
		.prepare(
			`SELECT run.run_id FROM market_jquants_backfill_runs AS run
			JOIN market_jquants_backfill_previews AS preview ON preview.preview_id = run.preview_id
			WHERE run.mode = 'live' AND run.status = 'complete' AND run.session_count >= 200
			AND julianday(preview.to_session) - julianday(preview.from_session) >= 365
			ORDER BY run.created_at ASC, run.run_id ASC LIMIT 1`
		)
		.first<string>('run_id');
	if (initialized) {
		return { status: 'already_complete', runId: initialized };
	}
	const preview = await store.preview({ from, to, mode: 'live', latestReadySession: dailyTarget });
	const run = await store.commit(preview.previewId, 'live');
	const resumed = await store.resume(run.runId, { started: false });
	if (!resumed) return { status: 'already_open', runId: run.runId };
	return { status: 'started', runId: run.runId };
}
