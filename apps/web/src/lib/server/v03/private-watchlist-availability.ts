import { ANALYSIS_PREFIX } from './artifacts.ts';

const recoveryLimit = 8;
const recoveryWindow = 7 * 24 * 60 * 60_000;
const sqliteNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const outcomePrefix = `${ANALYSIS_PREFIX}private/watchlist/outcomes/`;
const outcomeSuffix = '.json.gz';

const eligiblePublication = `run.status = 'complete' AND run.source = 'private'
	AND run.scope = 'watchlist' AND run.market = 'JP' AND run.published_at IS NOT NULL
	AND strftime('%Y-%m-%dT%H:%M:%fZ', run.published_at) IS run.published_at
	AND length(run.snapshot_sha256) = 64 AND run.snapshot_sha256 NOT GLOB '*[^a-f0-9]*'
	AND NOT EXISTS (SELECT 1 FROM private_watchlist_publication_witnesses AS proof WHERE proof.run_key = run.run_key)
	AND EXISTS (
		SELECT 1 FROM private_watchlist_signals AS signal WHERE signal.first_run_key = run.run_key
			AND signal.first_published_at = run.published_at AND signal.first_session_date = run.session_date
			AND signal.first_input_manifest_hash = run.input_manifest_hash
	)`;

const eligibleOutcome = `evaluation.status != 'pending' AND evaluation.evaluated_at IS NOT NULL
	AND evaluation.due_at IS NOT NULL AND evaluation.evaluated_at >= evaluation.due_at
	AND strftime('%Y-%m-%dT%H:%M:%fZ', evaluation.evaluated_at) IS evaluation.evaluated_at
	AND strftime('%Y-%m-%dT%H:%M:%fZ', evaluation.due_at) IS evaluation.due_at
	AND evaluation.entry_date IS NOT NULL AND evaluation.exit_date IS NOT NULL
	AND evaluation.artifact_key GLOB '${outcomePrefix}*${outcomeSuffix}'
	AND length(evaluation.artifact_key) = ${outcomePrefix.length + 64 + outcomeSuffix.length}
	AND substr(evaluation.artifact_key, ${outcomePrefix.length + 1}, 64) NOT GLOB '*[^a-f0-9]*'
	AND json_extract(evaluation.outcome_json, '$.status') = evaluation.status
	AND NOT EXISTS (SELECT 1 FROM private_watchlist_outcome_witnesses AS proof
		WHERE proof.event_id = evaluation.event_id AND proof.horizon = evaluation.horizon)`;

/** Record a conservative availability time in a write after the source is committed. */
export class PrivateWatchlistAvailability {
	private readonly db: D1Database;
	private readonly now: () => number;

	constructor(db: D1Database, now = Date.now) {
		this.db = db;
		this.now = now;
	}

	private get clock() {
		return this.now === Date.now ? `max(?1, ${sqliteNow})` : '?1';
	}

	private publications(filter: string) {
		return this.db.prepare(
			`INSERT INTO private_watchlist_publication_witnesses
			(run_key, published_at, manifest_hash, snapshot_hash, witnessed_at)
			SELECT run.run_key, run.published_at, run.input_manifest_hash, run.snapshot_sha256,
				max(${this.clock}, run.published_at)
			FROM analysis_runs AS run WHERE ${eligiblePublication} ${filter}
			ON CONFLICT(run_key) DO NOTHING`
		);
	}

	private outcomes(filter: string) {
		return this.db.prepare(
			`INSERT INTO private_watchlist_outcome_witnesses (event_id, horizon, entry_date, exit_date, due_at,
				evaluated_at, status, artifact_key, outcome_json, calendar_coverage, witnessed_at)
			SELECT evaluation.event_id, evaluation.horizon, evaluation.entry_date, evaluation.exit_date,
				evaluation.due_at, evaluation.evaluated_at, evaluation.status,
				evaluation.artifact_key, evaluation.outcome_json, evaluation.calendar_coverage,
				max(${this.clock}, evaluation.evaluated_at, evaluation.due_at)
			FROM private_watchlist_evaluations AS evaluation WHERE ${eligibleOutcome} ${filter}
			ON CONFLICT(event_id, horizon) DO NOTHING`
		);
	}

	async publication(runKey: string): Promise<boolean> {
		const at = new Date(this.now()).toISOString();
		const result = await this.publications('AND run.run_key = ?2').bind(at, runKey).run();
		return result.meta.changes === 1;
	}

	async outcome(eventId: string, horizon: number, artifactKey: string): Promise<boolean> {
		const at = new Date(this.now()).toISOString();
		const result = await this.outcomes(
			'AND evaluation.event_id = ?2 AND evaluation.horizon = ?3 AND evaluation.artifact_key = ?4'
		)
			.bind(at, eventId, horizon, artifactKey)
			.run();
		return result.meta.changes === 1;
	}

	async reconcile() {
		const now = this.now();
		const at = new Date(now).toISOString();
		const since = new Date(now - recoveryWindow).toISOString();
		const [publications, outcomes] = await this.db.batch([
			this.publications(
				`AND run.published_at >= ?2 ORDER BY run.published_at DESC, run.run_key LIMIT ${recoveryLimit}`
			).bind(at, since),
			this.outcomes(
				`AND evaluation.evaluated_at >= ?2
				ORDER BY evaluation.evaluated_at DESC, evaluation.event_id, evaluation.horizon LIMIT ${recoveryLimit}`
			).bind(at, since)
		]);
		return { publications: publications.meta.changes, outcomes: outcomes.meta.changes };
	}
}
