import type { ExchangeCalendarYears } from '@trendivis/providers';
import { scheduledScanDate } from '../market-scan-schedule.ts';
import { InsightsSnapshotStore } from '../insights/snapshot-store.ts';
import { AnalysisInputError, type AnalysisRequest } from './context.ts';
import { maySendMarketData, type LlmProvider } from './data-policy.ts';
import { resolveOpenRouterApiKey } from './credentials.ts';
import {
	AnalysisRequestConflict,
	executeAnalysis,
	markExpiredRuns,
	startAnalysis,
	type AnalysisEnv
} from './runs.ts';

const owner = 'owner:1';

/** One bounded batch per recovery tick, only after the matching session was published. */
export async function runScheduledAnalyses(
	env: AnalysisEnv,
	time: number,
	calendarYears?: ExchangeCalendarYears
) {
	await markExpiredRuns(env.DB);
	const { results: queued } = await env.DB.prepare(
		"SELECT id FROM ai_market_runs WHERE status='queued' ORDER BY requested_at, id LIMIT 2"
	).all<{ id: string }>();
	for (const { id } of queued) await executeAnalysis(env, id);
	const policy = await env.DB.prepare('SELECT id FROM ai_budget_policy WHERE id=1').first();
	if (!policy || !(await resolveOpenRouterApiKey(env.DB, env))) return;
	const store = new InsightsSnapshotStore(env.DB, env.HISTORY);
	for (const market of ['JP', 'US'] as const) {
		const session = scheduledScanDate(market, time, calendarYears);
		const summary = session && (await store.getLatestSummary(market));
		if (!summary || summary.session !== session || Date.parse(summary.cutoff) > time) continue;
		const dataset = market === 'JP' ? 'jp-equity' : 'us-equity';
		for (const kind of ['market', 'instrument'] as const) {
			const task = await env.DB.prepare(
				`SELECT t.provider,t.upstream_provider FROM ai_task_settings t JOIN ai_connections c
			  ON c.provider=t.provider AND c.enabled=1
			  WHERE t.task=? AND t.enabled=1 AND t.provider='openrouter'`
			)
				.bind(kind)
				.first<{ provider: LlmProvider; upstream_provider: string | null }>();
			if (
				!task ||
				!(await maySendMarketData(env.DB, [dataset], task.provider, task.upstream_provider))
			)
				continue;
			const prefix = `auto:${market}:${session}:${kind}:`;
			const subjects =
				kind === 'market'
					? [[]]
					: (
							await env.DB.prepare(
								`SELECT s.instrument_id FROM insights_saved_company s
				 WHERE s.owner_key=?1 AND s.mode='private' AND s.market=?2
				   AND EXISTS (SELECT 1 FROM insights_snapshot_security_catalog c
				     WHERE c.snapshot_id=?4 AND c.instrument_id=s.instrument_id)
				   AND NOT EXISTS (SELECT 1 FROM ai_market_runs r WHERE r.owner=?1 AND r.request_key=?3||s.instrument_id)
				   AND NOT EXISTS (SELECT 1 FROM ai_cached_request_keys k WHERE k.owner=?1 AND k.request_key=?3||s.instrument_id)
				 ORDER BY s.updated_at DESC,s.instrument_id LIMIT 8`
							)
								.bind(owner, market, prefix, summary.snapshotId)
								.all<{ instrument_id: string }>()
						).results.map(({ instrument_id }) => [instrument_id]);
			let registered = 0;
			for (const ids of subjects) {
				const requestKey = prefix + (ids[0] ?? 'all');
				const request: AnalysisRequest = { kind, market, subjects: ids };
				try {
					const run = await startAnalysis(env, owner, request, {
						requestKey,
						expectedSession: session
					});
					if (run.status === 'queued') await executeAnalysis(env, run.id);
					if (++registered >= 2) break;
				} catch (error) {
					if (!(error instanceof AnalysisInputError || error instanceof AnalysisRequestConflict))
						throw error;
				}
			}
		}
	}
}
