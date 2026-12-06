import type { Market } from '@trendivis/contracts';
import { ANALYSIS_PREFIX } from './artifacts.ts';
import type { AnalysisRunStatus } from './batch.ts';

const rawPrefix = `${ANALYSIS_PREFIX}raw/`;
const retainedArtifactKinds = ['raw_manifest', 'normalized_parquet'] as const;

export function isFixtureRunPurged(error: unknown): boolean {
	return error instanceof Error && error.message.includes('fixture_run_purged');
}

type PurgeBlock = 'run_not_terminal' | 'not_fixture_run';
type RetentionFailure =
	PurgeBlock | 'invalid_run_key' | 'invalid_confirmation' | 'run_not_found' | 'cleanup_pending';

export class FixtureRetentionError extends Error {
	readonly status: 400 | 404 | 409 | 503;
	readonly code: RetentionFailure;

	constructor(
		status: FixtureRetentionError['status'],
		code: RetentionFailure,
		message: string,
		options?: ErrorOptions
	) {
		super(message, options);
		this.name = 'FixtureRetentionError';
		this.status = status;
		this.code = code;
	}
}

interface RunMetadata {
	run_key: string;
	market: Market;
	session_date: string;
	run_status: AnalysisRunStatus;
	was_published: number;
	snapshot_references: number;
	research_count: number;
	backtest_count: number;
}

interface RetentionRow extends RunMetadata {
	requested_at: string;
	completed_at: string | null;
}

interface LiveRunRow extends RunMetadata {
	fixture: number;
}

interface RetentionBucket {
	list(options: { prefix: string; limit: number; cursor?: string }): Promise<{
		objects: readonly { key: string }[];
		truncated: boolean;
		cursor?: string;
	}>;
	delete(keys: string[]): Promise<void>;
}

export interface FixtureRetentionPreview {
	runKey: string;
	market: Market;
	sessionDate: string;
	status: AnalysisRunStatus;
	canPurge: boolean;
	reason: PurgeBlock | null;
	confirmation: string;
	researchCount: number;
	backtestCount: number;
	wasPublished: boolean;
	snapshotReferences: number;
	retainedArtifactKinds: typeof retainedArtifactKinds;
	purgeState: 'available' | 'pending' | 'complete';
}

export interface FixturePurgeResult {
	runKey: string;
	market: Market;
	sessionDate: string;
	status: 'complete';
	requestedAt: string;
	completedAt: string;
	retainedArtifactKinds: typeof retainedArtifactKinds;
}

function assertRunKey(runKey: string): void {
	if (!/^[0-9a-f]{64}$/.test(runKey)) {
		throw new FixtureRetentionError(400, 'invalid_run_key', 'Use a fixture analysis run ID.');
	}
}

function blocked(row: LiveRunRow): PurgeBlock | null {
	if (!row.fixture) return 'not_fixture_run';
	if (row.run_status === 'queued' || row.run_status === 'active') return 'run_not_terminal';
	return null;
}

// Capture only metadata. Raw manifests and monthly partitions may be shared across run IDs.
const runMetadata = `r.run_key, r.market, r.session_date, r.status AS run_status,
	r.published_at IS NOT NULL AS was_published, r.snapshot_key IS NOT NULL AS snapshot_references,
	(SELECT count(*) FROM analysis_research WHERE run_key = r.run_key) AS research_count,
	(SELECT count(*) FROM analysis_backtests WHERE run_key = r.run_key) AS backtest_count`;

export class FixtureRetentionStore {
	private readonly db: D1Database;
	private readonly bucket: RetentionBucket;

	constructor(db: D1Database, bucket: RetentionBucket) {
		this.db = db;
		this.bucket = bucket;
	}

	private liveRun(runKey: string): D1PreparedStatement {
		return this.db
			.prepare(
				`SELECT ${runMetadata},
			r.manifest_key IS (?2 || r.input_manifest_hash || '.json.gz') AS fixture
			FROM analysis_runs AS r WHERE r.run_key = ?1 AND r.source = 'fixture' AND r.scope = 'default'`
			)
			.bind(runKey, rawPrefix);
	}

	private tombstone(runKey: string): D1PreparedStatement {
		return this.db.prepare('SELECT * FROM analysis_retention WHERE run_key = ?').bind(runKey);
	}

	async preview(runKey: string): Promise<FixtureRetentionPreview | null> {
		assertRunKey(runKey);
		const [saved, current] = await this.db.batch<RetentionRow | LiveRunRow>([
			this.tombstone(runKey),
			this.liveRun(runKey)
		]);
		const row = saved.results[0] ?? current.results[0];
		if (!row) return null;
		const reason = 'fixture' in row ? blocked(row) : null;
		return {
			runKey: row.run_key,
			market: row.market,
			sessionDate: row.session_date,
			status: row.run_status,
			canPurge: reason === null,
			reason,
			confirmation: `PURGE ${runKey}`,
			researchCount: row.research_count,
			backtestCount: row.backtest_count,
			wasPublished: Boolean(row.was_published),
			snapshotReferences: row.snapshot_references,
			retainedArtifactKinds,
			purgeState: 'completed_at' in row ? (row.completed_at ? 'complete' : 'pending') : 'available'
		};
	}

	private async detach(runKey: string): Promise<RetentionRow> {
		// The tombstone and every D1 delete commit together. It also fences late writers.
		const result = await this.db.batch<RetentionRow | LiveRunRow>([
			this.db
				.prepare(
					`INSERT INTO analysis_retention (run_key, market, session_date, run_status,
				was_published, snapshot_references, research_count, backtest_count, requested_at)
				SELECT ${runMetadata}, ?3 FROM analysis_runs AS r
				WHERE r.run_key = ?1 AND r.source = 'fixture' AND r.scope = 'default'
					AND r.status IN ('complete', 'partial', 'failed')
					AND r.manifest_key = ?2 || r.input_manifest_hash || '.json.gz'
				ON CONFLICT (run_key) DO NOTHING`
				)
				.bind(runKey, rawPrefix, new Date().toISOString()),
			this.db
				.prepare(
					`WITH target AS (
					SELECT r.sequence, r.market FROM analysis_runs AS r
					JOIN analysis_retention AS t USING (run_key)
					WHERE r.run_key = ? AND r.source = 'fixture' AND r.scope = 'default'
				), fallback AS (
					SELECT r.sequence FROM analysis_runs AS r JOIN target AS p USING (market)
					WHERE r.source = 'fixture' AND r.scope = 'default'
						AND r.sequence != p.sequence AND r.published_at IS NOT NULL
					ORDER BY r.session_date DESC, r.input_cutoff_at DESC, r.sequence DESC LIMIT 1
				)
				UPDATE analysis_publications SET run_sequence = (SELECT sequence FROM fallback)
				WHERE source = 'fixture' AND scope = 'default' AND run_sequence = (SELECT sequence FROM target)
					AND EXISTS (SELECT 1 FROM fallback)`
				)
				.bind(runKey),
			this.db
				.prepare(
					`DELETE FROM analysis_publications WHERE source = 'fixture' AND scope = 'default' AND run_sequence = (
					SELECT r.sequence FROM analysis_runs AS r JOIN analysis_retention AS t USING (run_key)
					WHERE r.run_key = ? AND r.source = 'fixture' AND r.scope = 'default'
				)`
				)
				.bind(runKey),
			this.db
				.prepare(
					`DELETE FROM analysis_research WHERE run_key = (
					SELECT run_key FROM analysis_retention WHERE run_key = ?
				)`
				)
				.bind(runKey),
			this.db
				.prepare(
					`DELETE FROM analysis_backtests WHERE run_key = (
					SELECT run_key FROM analysis_retention WHERE run_key = ?
				)`
				)
				.bind(runKey),
			this.db
				.prepare(
					`DELETE FROM analysis_runs WHERE source = 'fixture' AND scope = 'default' AND run_key = (
					SELECT run_key FROM analysis_retention WHERE run_key = ?
				)`
				)
				.bind(runKey),
			this.tombstone(runKey),
			this.liveRun(runKey)
		]);
		const row = result.at(-2)?.results[0] ?? result.at(-1)?.results[0];
		if (!row) {
			throw new FixtureRetentionError(404, 'run_not_found', 'Fixture analysis run was not found.');
		}
		if ('completed_at' in row) return row;
		if (blocked(row) === 'not_fixture_run') {
			throw new FixtureRetentionError(
				409,
				'not_fixture_run',
				'Only stored synthetic fixture runs can be purged.'
			);
		}
		throw new FixtureRetentionError(
			409,
			'run_not_terminal',
			'Purge requires a completed, partial, or failed fixture run.'
		);
	}

	private async sweep(row: RetentionRow): Promise<void> {
		const scopes = [
			{
				prefix: `analysis/v1/staged/${row.market}/${row.session_date}/${row.run_key}/`,
				filename: /^[0-9a-f]{64}\.json$/
			},
			{
				prefix: `${ANALYSIS_PREFIX}features/${row.run_key}/`,
				filename: /^[0-9a-f]{64}\.json\.gz$/
			},
			{
				prefix: `${ANALYSIS_PREFIX}backtests/${row.run_key}/`,
				filename: /^[0-9a-f]{64}\.json\.gz$/
			}
		];
		for (const scope of scopes) {
			let cursor: string | undefined;
			do {
				const page = await this.bucket.list({ prefix: scope.prefix, limit: 100, cursor });
				const keys = page.objects
					.map(({ key }) => key)
					.filter(
						(key) =>
							key.startsWith(scope.prefix) && scope.filename.test(key.slice(scope.prefix.length))
					);
				if (keys.length) await this.bucket.delete(keys);
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		}
	}

	async purge(runKey: string, confirmation: string): Promise<FixturePurgeResult> {
		assertRunKey(runKey);
		if (confirmation !== `PURGE ${runKey}`) {
			throw new FixtureRetentionError(
				400,
				'invalid_confirmation',
				'Enter the exact confirmation for this fixture run.'
			);
		}
		const row = await this.detach(runKey);
		let completedAt: string | null;
		try {
			await this.sweep(row);
			completedAt = await this.db
				.prepare(
					`UPDATE analysis_retention
				SET completed_at = COALESCE(completed_at, ?1) WHERE run_key = ?2 RETURNING completed_at`
				)
				.bind(new Date().toISOString(), runKey)
				.first<string>('completed_at');
			if (!completedAt) throw new Error('Missing retention tombstone');
		} catch (cause) {
			throw new FixtureRetentionError(
				503,
				'cleanup_pending',
				'Fixture metadata was removed. Repeat the purge to finish artifact cleanup.',
				{ cause }
			);
		}
		return {
			runKey,
			market: row.market,
			sessionDate: row.session_date,
			status: 'complete',
			requestedAt: row.requested_at,
			completedAt,
			retainedArtifactKinds
		};
	}
}
