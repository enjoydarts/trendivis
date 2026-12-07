export interface WatchlistChunkResultRef {
	partIndex: number;
	artifactHash: string;
	failed: boolean;
	attempt: number;
}

export type WatchlistChunkSaveResult =
	| { status: 'saved' | 'replayed'; part: WatchlistChunkResultRef }
	| { status: 'invalid_lease' | 'conflict' };

type ChunkResultRow = Omit<WatchlistChunkResultRef, 'failed'> & { failed: 0 | 1 };
const digestPattern = /^[a-f0-9]{64}$/;
const maximumParts = 800;
const watchlistScope = "run.source = 'private' AND run.scope = 'watchlist'";
const resultFields = 'part_index AS partIndex, artifact_sha256 AS artifactHash, failed, attempt';
const joinedResults = `FROM analysis_runs AS run
	JOIN watchlist_chunk_results AS result ON result.run_key = run.run_key`;
const effectiveResults = `run.run_key = ?1 AND ${watchlistScope}
	AND result.attempt <= ?2 AND (result.failed = 0 OR result.attempt = ?2)`;

// Batch leases currently use ISO milliseconds. Compare at fixed microsecond precision for
// either stored timestamp format so a lease expiring exactly at the cutoff is ineligible.
const activeLease = `run.run_key = ?1 AND ${watchlistScope}
	AND run.status = 'active' AND run.lease_token = ?2
	AND (CASE WHEN length(run.lease_expires_at) = 24
		THEN substr(run.lease_expires_at, 1, 23) || '000Z' ELSE run.lease_expires_at END) > ?3`;

function validateRunKey(runKey: string) {
	if (typeof runKey !== 'string' || !digestPattern.test(runKey)) {
		throw new Error('Invalid watchlist analysis run key');
	}
}

function validateAttempt(attempt: number) {
	if (!Number.isSafeInteger(attempt) || attempt < 1) {
		throw new Error('Invalid watchlist analysis attempt');
	}
}

function validatePartIndex(partIndex: number) {
	if (!Number.isSafeInteger(partIndex) || partIndex < 0) {
		throw new Error('Invalid watchlist analysis part index');
	}
}

function toPart(row: ChunkResultRow): WatchlistChunkResultRef {
	return { ...row, failed: row.failed === 1 };
}

export class WatchlistChunkResultStore {
	private readonly db: D1Database;
	private readonly now: () => number;

	constructor(db: D1Database, { now = Date.now } = {}) {
		this.db = db;
		this.now = now;
	}

	async save(
		runKey: string,
		leaseToken: string,
		partIndex: number,
		artifactHash: string,
		failed: boolean
	): Promise<WatchlistChunkSaveResult> {
		validateRunKey(runKey);
		validatePartIndex(partIndex);
		if (typeof artifactHash !== 'string' || !digestPattern.test(artifactHash)) {
			throw new Error('Invalid watchlist analysis artifact hash');
		}
		if (typeof failed !== 'boolean') throw new Error('Invalid watchlist analysis failure flag');
		if (typeof leaseToken !== 'string' || !leaseToken || leaseToken.length > 128) {
			return { status: 'invalid_lease' };
		}
		const at = `${new Date(this.now()).toISOString().slice(0, -1)}000Z`;
		const args = [runKey, leaseToken, at, partIndex];
		const [saved, existing] = await this.db.batch<ChunkResultRow>([
			this.db
				.prepare(
					`INSERT INTO watchlist_chunk_results (run_key, part_index, attempt, artifact_sha256, failed)
					SELECT run.run_key, ?4, run.attempts, ?5, ?6 FROM analysis_runs AS run
					WHERE ${activeLease} AND NOT EXISTS (
						SELECT 1 FROM watchlist_chunk_results AS previous
						WHERE previous.run_key = run.run_key AND previous.part_index = ?4 AND previous.failed = 0
					)
					ON CONFLICT DO NOTHING RETURNING ${resultFields}`
				)
				.bind(...args, artifactHash, Number(failed)),
			this.db
				.prepare(
					`SELECT ${resultFields} ${joinedResults}
					WHERE ${activeLease} AND result.part_index = ?4
						AND result.attempt <= run.attempts AND (result.failed = 0 OR result.attempt = run.attempts)
					ORDER BY result.failed LIMIT 1`
				)
				.bind(...args)
		]);
		if (saved.results[0]) return { status: 'saved', part: toPart(saved.results[0]) };
		const row = existing.results[0];
		if (!row) return { status: 'invalid_lease' };
		const part = toPart(row);
		return part.artifactHash === artifactHash && part.failed === failed
			? { status: 'replayed', part }
			: { status: 'conflict' };
	}

	async list(runKey: string, attempt: number): Promise<WatchlistChunkResultRef[]> {
		validateRunKey(runKey);
		validateAttempt(attempt);
		const { results } = await this.db
			.prepare(
				`SELECT ${resultFields} ${joinedResults} WHERE ${effectiveResults}
				ORDER BY result.part_index`
			)
			.bind(runKey, attempt)
			.all<ChunkResultRow>();
		return results.map(toPart);
	}

	async coverage(runKey: string, attempt: number, partCount: number) {
		validateRunKey(runKey);
		validateAttempt(attempt);
		const counts = await this.db
			.prepare(
				`SELECT count(*) AS total, count(DISTINCT result.part_index) AS distinctParts,
					min(result.part_index) AS firstPart, max(result.part_index) AS lastPart,
					count(*) FILTER (WHERE result.failed = 0) AS successes
				${joinedResults} WHERE ${effectiveResults}`
			)
			.bind(runKey, attempt)
			.first<{
				total: number;
				distinctParts: number;
				firstPart: number | null;
				lastPart: number | null;
				successes: number;
			}>();
		return {
			complete:
				counts?.total === partCount &&
				counts.distinctParts === partCount &&
				counts.firstPart === 0 &&
				counts.lastPart === partCount - 1,
			allSucceeded: counts?.successes === partCount
		};
	}

	async nextUnfinished(runKey: string, attempt: number, partCount: number): Promise<number | null> {
		validateRunKey(runKey);
		validateAttempt(attempt);
		if (!Number.isSafeInteger(partCount) || partCount < 1 || partCount > maximumParts) {
			throw new Error('Invalid watchlist analysis part count');
		}

		// Advance only through committed results. The partial success index spans attempts, while
		// the primary key identifies any result for this attempt. The walk ends at the first gap.
		const row = await this.db
			.prepare(
				`WITH RECURSIVE covered(part_index) AS (
				SELECT coalesce(frontier.next_part_index, 0)
				FROM analysis_runs AS run
				LEFT JOIN watchlist_chunk_frontiers AS frontier ON frontier.run_key = run.run_key
					AND frontier.attempt = ?2
				WHERE run.run_key = ?1 AND ${watchlistScope} AND run.attempts = ?2
					AND ?3 <= run.eligible_count
					AND ?3 = coalesce((
						SELECT part_count FROM watchlist_chunk_frontiers WHERE run_key = ?1 LIMIT 1
					), ?3)
					AND NOT EXISTS (
						SELECT 1 FROM watchlist_chunk_results WHERE run_key = ?1 AND part_index >= ?3
					)
				UNION ALL
				SELECT covered.part_index + 1 FROM covered
				WHERE covered.part_index < ?3 AND (
					EXISTS (
						SELECT 1 FROM watchlist_chunk_results
						WHERE run_key = ?1 AND part_index = covered.part_index AND failed = 0 AND attempt <= ?2
					) OR EXISTS (
						SELECT 1 FROM watchlist_chunk_results
						WHERE run_key = ?1 AND part_index = covered.part_index AND attempt = ?2
					)
				)
			)
			INSERT INTO watchlist_chunk_frontiers (run_key, attempt, part_count, next_part_index)
			SELECT ?1, ?2, ?3, max(part_index) FROM covered HAVING count(*) > 0
			ON CONFLICT (run_key, attempt) DO UPDATE SET
				next_part_index = max(watchlist_chunk_frontiers.next_part_index, excluded.next_part_index)
			RETURNING next_part_index`
			)
			.bind(runKey, attempt, partCount)
			.first<number>('next_part_index');
		if (row === null)
			throw new Error('Watchlist run, attempt, or part count does not match its frontier');
		return row === partCount ? null : row;
	}

	async get(
		runKey: string,
		partIndex: number,
		attempt: number
	): Promise<WatchlistChunkResultRef | null> {
		validateRunKey(runKey);
		validatePartIndex(partIndex);
		validateAttempt(attempt);
		const row = await this.db
			.prepare(
				`SELECT ${resultFields} ${joinedResults} WHERE ${effectiveResults}
				AND result.part_index = ?3 ORDER BY result.failed LIMIT 1`
			)
			.bind(runKey, attempt, partIndex)
			.first<ChunkResultRow>();
		return row ? toPart(row) : null;
	}
}
