import type { AnalysisRunStatus } from './batch.ts';

export interface WatchlistJournalRun {
	runKey: string;
	sessionDate: string;
	inputCutoffAt: string;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	publishedAt: string | null;
	retryAfterAt: string | null;
	attempts: number;
	status: AnalysisRunStatus;
	eligibleCount: number;
	completedCount: number;
	failedCount: number;
	candidateCount: number;
	featureVersion: string;
	strategyVersion: string;
	error: string | null;
}

export interface WatchlistJournalPublication {
	runKey: string;
	sessionDate: string;
	publishedAt: string;
}

interface JournalFailure {
	instrumentId: string;
	reason: string;
}

interface JournalListOptions {
	before?: number;
	status?: AnalysisRunStatus;
}

type JournalListRow = WatchlistJournalRun & { sequence: number };

const pageSize = 25;
const watchlistScope = "run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'";
const runColumns = `run.run_key AS runKey, run.session_date AS sessionDate, run.input_cutoff_at AS inputCutoffAt,
	run.created_at AS createdAt, run.started_at AS startedAt, run.finished_at AS finishedAt,
	run.published_at AS publishedAt, run.retry_after_at AS retryAfterAt, run.attempts, run.status,
	run.eligible_count AS eligibleCount, run.completed_count AS completedCount, run.failed_count AS failedCount,
	run.candidate_count AS candidateCount, run.feature_version AS featureVersion,
	run.strategy_version AS strategyVersion, run.error`;

export class WatchlistRunJournal {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async list({ before, status }: JournalListOptions = {}): Promise<{
		items: WatchlistJournalRun[];
		nextBefore: number | null;
		publication: WatchlistJournalPublication | null;
	}> {
		if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
			throw new Error('Invalid watchlist run journal cursor');
		}
		const [listed, publication] = await this.db.batch<JournalListRow | WatchlistJournalPublication>(
			[
				this.db
					.prepare(
						`SELECT run.sequence, ${runColumns} FROM analysis_runs AS run
						WHERE ${watchlistScope}
							AND run.sequence <= coalesce(?1 - 1, 9223372036854775807)
							AND (?2 IS NULL OR run.status = ?2)
						ORDER BY run.sequence DESC LIMIT ?3`
					)
					.bind(before ?? null, status ?? null, pageSize + 1),
				this.db.prepare(
					`SELECT run.run_key AS runKey, run.session_date AS sessionDate, run.published_at AS publishedAt
					FROM analysis_publications AS publication
					JOIN analysis_runs AS run ON run.sequence = publication.run_sequence
					WHERE publication.source = 'private' AND publication.scope = 'watchlist'
						AND publication.market = 'JP' AND ${watchlistScope}
						AND run.status = 'complete' AND run.published_at IS NOT NULL`
				)
			]
		);
		const rows = listed.results as JournalListRow[];
		const page = rows.slice(0, pageSize).map(({ sequence, ...run }) => ({ sequence, run }));
		return {
			items: page.map(({ run }) => run),
			nextBefore: rows.length > pageSize ? (page.at(-1)?.sequence ?? null) : null,
			publication: (publication.results[0] as WatchlistJournalPublication | undefined) ?? null
		};
	}

	async detail(
		runKey: string,
		after?: string
	): Promise<{
		run: WatchlistJournalRun;
		failures: { items: JournalFailure[]; nextAfter: string | null };
		canRetry: boolean;
	} | null> {
		const [detail, failures] = await this.db.batch<WatchlistJournalRun | JournalFailure>([
			this.db
				.prepare(
					`SELECT ${runColumns} FROM analysis_runs AS run WHERE run.run_key = ? AND ${watchlistScope}`
				)
				.bind(runKey),
			this.db
				.prepare(
					`SELECT failure.key AS instrumentId, failure.value AS reason
					FROM analysis_runs AS run CROSS JOIN json_each(run.failures_json) AS failure
					WHERE run.run_key = ?1 AND ${watchlistScope} AND (?2 IS NULL OR failure.key > ?2)
					ORDER BY failure.key LIMIT ?3`
				)
				.bind(runKey, after ?? null, pageSize + 1)
		]);
		const run = detail.results[0] as WatchlistJournalRun | undefined;
		if (!run) return null;
		const rows = failures.results as JournalFailure[];
		const items = rows.slice(0, pageSize);
		return {
			run,
			failures: {
				items,
				nextAfter: rows.length > pageSize ? (items.at(-1)?.instrumentId ?? null) : null
			},
			canRetry: (run.status === 'partial' || run.status === 'failed') && run.retryAfterAt !== null
		};
	}
}
