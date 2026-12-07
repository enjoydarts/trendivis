import type { Market, SignalEvent } from '@trendivis/contracts';

export type AnalysisRunStatus = 'queued' | 'active' | 'complete' | 'partial' | 'failed';
export type AnalysisSource = 'fixture' | 'private';
export type AnalysisScope = 'default' | 'watchlist';

export interface AnalysisBatchInput {
	market: Market;
	sessionDate: string;
	inputManifestHash: string;
	featureVersion: string;
	strategyVersion: string;
	eligibleInstrumentIds: readonly string[];
	inputCutoffAt?: string;
	manifestKey?: string;
}

export interface AnalysisRun {
	runKey: string;
	market: Market;
	sessionDate: string;
	inputManifestHash: string;
	manifestKey: string | null;
	inputCutoffAt: string;
	featureVersion: string;
	strategyVersion: string;
	status: AnalysisRunStatus;
	eligibleInstrumentIds: readonly string[];
	eligibleCount: number;
	completedCount: number;
	failedCount: number;
	candidateCount: number;
	failures: Record<string, string>;
	error: string | null;
	attempts: number;
	leaseExpiresAt: string | null;
	retryAfterAt: string | null;
	createdAt: string;
	startedAt: string | null;
	heartbeatAt: string | null;
	finishedAt: string | null;
	publishedAt: string | null;
}

export interface AnalysisLease {
	run: AnalysisRun;
	leaseToken: string;
	leaseExpiresAt: string;
}

export interface AnalysisBatchResult<TResult> {
	completedInstrumentIds: readonly string[];
	candidateCount: number;
	result: TResult;
	failures?: Readonly<Record<string, string>>;
}

export interface AnalysisPublished<TResult> {
	run: AnalysisRun;
	result: TResult;
	publishedAt: string;
	stale: boolean;
}

interface BatchOptions<TResult> {
	source?: AnalysisSource;
	scope?: AnalysisScope;
	now?: () => number;
	leaseMs?: number;
	maxAttempts?: number;
	retryBaseMs?: number;
	random?: () => number;
	publicationEvents?: (result: TResult) => readonly SignalEvent[];
}

export interface AnalysisSnapshotBucket {
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
	put(
		key: string,
		value: ArrayBuffer,
		options: {
			sha256: string;
			onlyIf: { etagDoesNotMatch: string };
			httpMetadata: { contentType: string };
		}
	): Promise<object | null>;
}

export class AnalysisSnapshotIntegrityError extends Error {}

interface RunRow {
	run_key: string;
	market: Market;
	session_date: string;
	input_manifest_hash: string;
	manifest_key: string | null;
	input_cutoff_at: string;
	feature_version: string;
	strategy_version: string;
	eligible_ids_json: string;
	eligible_count: number;
	status: AnalysisRunStatus;
	attempts: number;
	lease_token: string | null;
	lease_expires_at: string | null;
	completion_token: string | null;
	retry_after_at: string | null;
	completed_count: number;
	failed_count: number;
	candidate_count: number;
	failures_json: string;
	error: string | null;
	snapshot_key: string | null;
	snapshot_sha256: string | null;
	created_at: string;
	started_at: string | null;
	heartbeat_at: string | null;
	finished_at: string | null;
	published_at: string | null;
}

const snapshotVersion = 1;
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const isoAt = (msec: number) => new Date(msec).toISOString();

function dateIsValid(date: string): boolean {
	const msec = Date.parse(`${date}T00:00:00Z`);
	return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(msec) && isoAt(msec).startsWith(date);
}

function normalizeCutoff(value: string): string {
	const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(
		value
	);
	if (!match || !dateIsValid(match[1]) || !Number.isFinite(Date.parse(value))) {
		throw new Error('Invalid batch input cutoff timestamp');
	}
	const fraction = (match[3] ?? '').padEnd(6, '0');
	const utc = `${match[1]}T${match[2]}`;
	if (!isoAt(Date.parse(value)).startsWith(utc)) {
		throw new Error('Invalid batch input cutoff timestamp');
	}
	return `${utc}.${fraction}Z`;
}

async function digest(bytes: ArrayBuffer): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function encode(value: unknown): ArrayBuffer {
	return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

function toRun(row: RunRow): AnalysisRun {
	return {
		runKey: row.run_key,
		market: row.market,
		sessionDate: row.session_date,
		inputManifestHash: row.input_manifest_hash,
		manifestKey: row.manifest_key,
		inputCutoffAt: row.input_cutoff_at,
		featureVersion: row.feature_version,
		strategyVersion: row.strategy_version,
		status: row.status,
		eligibleInstrumentIds: JSON.parse(row.eligible_ids_json) as string[],
		eligibleCount: row.eligible_count,
		completedCount: row.completed_count,
		failedCount: row.failed_count,
		candidateCount: row.candidate_count,
		failures: JSON.parse(row.failures_json) as Record<string, string>,
		error: row.error,
		attempts: row.attempts,
		leaseExpiresAt: row.lease_expires_at,
		retryAfterAt: row.retry_after_at,
		createdAt: row.created_at,
		startedAt: row.started_at,
		heartbeatAt: row.heartbeat_at,
		finishedAt: row.finished_at,
		publishedAt: row.published_at
	};
}

// Each market run owns one job. The lease and terminal state share its D1 row.
export class AnalysisBatchStore<TResult> {
	private readonly db: D1Database;
	private readonly bucket: AnalysisSnapshotBucket;
	private readonly source: AnalysisSource;
	private readonly scope: AnalysisScope;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly maxAttempts: number;
	private readonly retryBaseMs: number;
	private readonly random: () => number;
	private readonly publicationEvents?: BatchOptions<TResult>['publicationEvents'];
	private readonly useDatabasePublicationClock: boolean;

	constructor(db: D1Database, bucket: AnalysisSnapshotBucket, options: BatchOptions<TResult> = {}) {
		this.db = db;
		this.bucket = bucket;
		this.source = options.source ?? 'fixture';
		this.scope = options.scope ?? 'default';
		this.now = options.now ?? Date.now;
		this.leaseMs = options.leaseMs ?? 5 * 60_000;
		this.maxAttempts = options.maxAttempts ?? 3;
		this.retryBaseMs = options.retryBaseMs ?? 5_000;
		this.random = options.random ?? Math.random;
		this.publicationEvents = options.publicationEvents;
		this.useDatabasePublicationClock = options.now === undefined;
		if (this.source !== 'fixture' && this.source !== 'private') {
			throw new Error('Invalid batch source');
		}
		if (this.scope !== 'default' && (this.scope !== 'watchlist' || this.source !== 'private')) {
			throw new Error('Invalid batch scope');
		}
		if (![this.leaseMs, this.maxAttempts, this.retryBaseMs].every(positiveInteger)) {
			throw new Error('Invalid batch lease or retry settings');
		}
	}

	private async findRun(runKey: string): Promise<RunRow | null> {
		return this.db
			.prepare('SELECT * FROM analysis_runs WHERE run_key = ? AND source = ? AND scope = ?')
			.bind(runKey, this.source, this.scope)
			.first();
	}

	async enqueue(input: AnalysisBatchInput): Promise<AnalysisRun> {
		const {
			market,
			sessionDate,
			inputManifestHash,
			featureVersion,
			strategyVersion,
			manifestKey = null
		} = input;
		if (
			(market !== 'JP' && market !== 'US') ||
			!dateIsValid(sessionDate) ||
			!/^[a-f0-9]{64}$/.test(inputManifestHash) ||
			!featureVersion.trim() ||
			!strategyVersion.trim() ||
			manifestKey === ''
		) {
			throw new Error('Invalid batch identity');
		}
		const eligibleIds = [...input.eligibleInstrumentIds].sort();
		if (eligibleIds.some((id, index) => !id.trim() || id === eligibleIds[index - 1])) {
			throw new Error('Invalid batch ranking scope: empty or duplicate instrument ID');
		}
		const eligibleIdsJson = JSON.stringify(eligibleIds);
		const identity = [market, sessionDate, inputManifestHash, featureVersion, strategyVersion];
		const namespace =
			this.scope === 'watchlist' ? 'analysis-private-watchlist-v1' : 'analysis-private-v1';
		const runKey = await digest(
			encode(this.source === 'fixture' ? identity : [namespace, ...identity])
		);
		const createdAt = isoAt(this.now());
		const cutoff = normalizeCutoff(input.inputCutoffAt ?? createdAt);
		await this.db
			.prepare(
				`INSERT INTO analysis_runs
					(run_key, source, scope, market, session_date, input_manifest_hash, manifest_key, input_cutoff_at,
					 feature_version, strategy_version, eligible_ids_json, eligible_count, status, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
				ON CONFLICT (run_key) DO NOTHING`
			)
			.bind(
				runKey,
				this.source,
				this.scope,
				market,
				sessionDate,
				inputManifestHash,
				manifestKey,
				cutoff,
				featureVersion,
				strategyVersion,
				eligibleIdsJson,
				eligibleIds.length,
				createdAt
			)
			.run();
		const run = await this.findRun(runKey);
		if (!run) throw new Error('Enqueued batch run is missing');
		if (
			run.eligible_ids_json !== eligibleIdsJson ||
			run.manifest_key !== manifestKey ||
			(input.inputCutoffAt !== undefined && run.input_cutoff_at !== cutoff)
		) {
			throw new Error('The same batch manifest changed its scope or metadata');
		}
		return toRun(run);
	}

	async getRun(runKey: string): Promise<AnalysisRun | null> {
		const row = await this.findRun(runKey);
		return row && toRun(row);
	}

	async listRuns(market?: Market, limit = 50): Promise<AnalysisRun[]> {
		if (!positiveInteger(limit) || limit > 100) throw new Error('Invalid batch run limit');
		const { results } = await this.db
			.prepare(
				`SELECT * FROM analysis_runs WHERE source = ?1 AND scope = ?2 AND (?3 IS NULL OR market = ?3)
				ORDER BY sequence DESC LIMIT ?4`
			)
			.bind(this.source, this.scope, market ?? null, limit)
			.all<RunRow>();
		return results.map(toRun);
	}

	async claim(runKey: string): Promise<AnalysisLease | null> {
		return typeof runKey === 'string' ? this.claimReady(runKey) : null;
	}

	claimNext(): Promise<AnalysisLease | null> {
		return this.claimReady(null);
	}

	private async claimReady(runKey: string | null): Promise<AnalysisLease | null> {
		const now = this.now();
		const at = isoAt(now);
		const leaseToken = crypto.randomUUID();
		const leaseExpiresAt = isoAt(now + this.leaseMs);
		const scope = 'source = ?1 AND scope = ?2';
		const ready = `${scope} AND attempts < ?4 AND
			((status = 'queued' AND (retry_after_at IS NULL OR retry_after_at <= ?3)) OR
			 (status = 'active' AND lease_expires_at <= ?3))`;
		// Select the oldest eligible run inside the update so concurrent pollers take different leases.
		const claimTarget =
			runKey === null
				? `sequence = (
					SELECT sequence FROM analysis_runs WHERE ${ready}
					ORDER BY CASE status WHEN 'queued' THEN coalesce(retry_after_at, created_at)
						ELSE lease_expires_at END, sequence LIMIT 1
				)`
				: `${ready} AND run_key = ?7`;
		const expireTarget = runKey === null ? '' : 'AND run_key = ?5';
		const parameters = [this.source, this.scope, at, this.maxAttempts];
		const explicitKey = runKey === null ? [] : [runKey];
		const [, claim] = await this.db.batch<RunRow>([
			this.db
				.prepare(
					`UPDATE analysis_runs SET status = 'failed', finished_at = ?3, last_failed_at = ?3,
					lease_token = NULL, lease_expires_at = NULL, failed_count = eligible_count,
					error = 'Analysis lease expired on the final attempt'
					WHERE ${scope} AND status = 'active' AND lease_expires_at <= ?3
						AND attempts >= ?4 ${expireTarget}`
				)
				.bind(...parameters, ...explicitKey),
			this.db
				.prepare(
					`UPDATE analysis_runs SET status = 'active', lease_token = ?5, lease_expires_at = ?6,
					started_at = COALESCE(started_at, ?3), heartbeat_at = ?3, attempts = attempts + 1,
					retry_after_at = NULL, completion_token = NULL, finished_at = NULL, error = NULL,
					completed_count = 0, failed_count = 0, candidate_count = 0, failures_json = '{}',
					snapshot_key = NULL, snapshot_sha256 = NULL
					WHERE ${claimTarget}
				RETURNING *`
				)
				.bind(...parameters, leaseToken, leaseExpiresAt, ...explicitKey)
		]);
		const row = claim.results[0];
		return row ? { run: toRun(row), leaseToken, leaseExpiresAt } : null;
	}

	async heartbeat(runKey: string, leaseToken: string): Promise<string | null> {
		const now = this.now();
		return this.db
			.prepare(
				`UPDATE analysis_runs SET lease_expires_at = ?1, heartbeat_at = ?2
			WHERE run_key = ?3 AND status = 'active' AND lease_token = ?4 AND lease_expires_at > ?2
				AND source = ?5 AND scope = ?6
			RETURNING lease_expires_at`
			)
			.bind(isoAt(now + this.leaseMs), isoAt(now), runKey, leaseToken, this.source, this.scope)
			.first('lease_expires_at');
	}

	private retryAfter(now: number, attempts: number): string | null {
		if (attempts >= this.maxAttempts) return null;
		const backoff = this.retryBaseMs * 2 ** (attempts - 1);
		return isoAt(now + Math.ceil(backoff * (0.5 + this.random() * 0.5)));
	}

	async retry(runKey: string): Promise<AnalysisRun | null> {
		const row = await this.db
			.prepare(
				`UPDATE analysis_runs SET status = 'queued', completion_token = NULL
			WHERE run_key = ? AND status IN ('partial', 'failed') AND retry_after_at IS NOT NULL
				AND attempts < ? AND source = ? AND scope = ?
			RETURNING *`
			)
			.bind(runKey, this.maxAttempts, this.source, this.scope)
			.first<RunRow>();
		return row && toRun(row);
	}

	private ownsLease(row: RunRow, leaseToken: string, now: string): boolean {
		return (
			row.status === 'active' &&
			row.lease_token === leaseToken &&
			row.lease_expires_at !== null &&
			row.lease_expires_at > now
		);
	}

	async getActiveLease(runKey: string, leaseToken: string): Promise<AnalysisLease | null> {
		const row = await this.findRun(runKey);
		if (!row?.lease_expires_at || !this.ownsLease(row, leaseToken, isoAt(this.now()))) return null;
		return { run: toRun(row), leaseToken, leaseExpiresAt: row.lease_expires_at };
	}

	private completedAttempt(runKey: string, leaseToken: string): D1PreparedStatement {
		return this.db
			.prepare(
				'SELECT * FROM analysis_runs WHERE run_key = ? AND completion_token = ? AND source = ? AND scope = ?'
			)
			.bind(runKey, leaseToken, this.source, this.scope);
	}

	async getCompletedAttempt(runKey: string, leaseToken: string): Promise<AnalysisRun | null> {
		const row = await this.completedAttempt(runKey, leaseToken).first<RunRow>();
		return row && toRun(row);
	}

	async fail(
		runKey: string,
		leaseToken: string,
		error: string,
		{ retryable = true }: { retryable?: boolean } = {}
	): Promise<AnalysisRun | null> {
		const before = await this.findRun(runKey);
		if (!before) return null;
		if (before.completion_token === leaseToken) return toRun(before);
		const now = this.now();
		if (!this.ownsLease(before, leaseToken, isoAt(now))) return null;
		const update = this.db
			.prepare(
				`UPDATE analysis_runs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
				completion_token = ?1, finished_at = ?2, last_failed_at = ?2, failed_count = eligible_count,
				error = ?3, retry_after_at = ?4
			WHERE run_key = ?5 AND status = 'active' AND lease_token = ?1 AND lease_expires_at > ?2
				AND source = ?6 AND scope = ?7`
			)
			.bind(
				leaseToken,
				isoAt(now),
				error,
				retryable ? this.retryAfter(now, before.attempts) : null,
				runKey,
				this.source,
				this.scope
			);
		return this.finishAttempt([update], runKey, leaseToken);
	}

	async finish(
		runKey: string,
		leaseToken: string,
		output: AnalysisBatchResult<TResult>
	): Promise<AnalysisRun | null> {
		const before = await this.findRun(runKey);
		if (!before) return null;
		if (before.completion_token === leaseToken) return toRun(before);
		if (!this.ownsLease(before, leaseToken, isoAt(this.now()))) return null;

		const eligible = toRun(before).eligibleInstrumentIds;
		const scope = new Set(eligible);
		const completed = new Set(output.completedInstrumentIds);
		if (completed.size !== output.completedInstrumentIds.length) {
			throw new Error('Batch result contains duplicate completed instrument IDs');
		}
		const reportedFailures = new Map(Object.entries(output.failures ?? {}));
		for (const id of completed) {
			if (!scope.has(id) || reportedFailures.has(id)) throw new Error('Invalid batch result scope');
		}
		for (const [id, reason] of reportedFailures) {
			if (!scope.has(id) || !reason.trim()) throw new Error('Invalid batch result failure scope');
		}
		if (
			!Number.isSafeInteger(output.candidateCount) ||
			output.candidateCount < 0 ||
			output.candidateCount > completed.size ||
			output.result === undefined
		) {
			throw new Error('Invalid batch candidate count or missing result');
		}
		const missing = eligible.filter((id) => !completed.has(id));
		const failures = Object.fromEntries(
			missing.map((id) => [id, reportedFailures.get(id) ?? 'Analysis did not complete'])
		);
		const status = missing.length ? 'partial' : 'complete';
		const events =
			status === 'complete' &&
			this.source === 'private' &&
			this.scope === 'watchlist' &&
			before.market === 'JP'
				? this.publicationEvents?.(output.result)
				: undefined;
		const bytes = encode({ version: snapshotVersion, runKey, result: output.result });
		const sha256 = await digest(bytes);
		const snapshotKey = this.snapshotKey(before, sha256);
		const saved = await this.bucket.put(snapshotKey, bytes, {
			sha256,
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'application/json' }
		});
		if (!saved) await this.readSnapshot(before, snapshotKey, sha256);

		const now = this.now();
		const at = isoAt(now);
		// A queued D1 request may arrive after the application timestamp, including across an open.
		const publicationTime =
			events && this.useDatabasePublicationClock
				? "max(?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
				: '?3';
		// R2 staging can outlive a lease. Only the token that closes the D1 job can publish.
		const statements = [
			this.db
				.prepare(
					`UPDATE analysis_runs SET status = ?1, lease_token = NULL, lease_expires_at = NULL,
					completion_token = ?2, finished_at = ?3, completed_count = ?4, failed_count = ?5,
					candidate_count = ?6, failures_json = ?7, snapshot_key = ?8, snapshot_sha256 = ?9,
					last_failed_at = CASE WHEN ?1 = 'partial' THEN ?3 ELSE last_failed_at END,
						published_at = CASE WHEN ?1 = 'complete' THEN ${publicationTime} ELSE NULL END,
					retry_after_at = ?10
					WHERE run_key = ?11 AND status = 'active' AND lease_token = ?2 AND lease_expires_at > ${publicationTime}
					AND source = ?12 AND scope = ?13`
				)
				.bind(
					status,
					leaseToken,
					at,
					completed.size,
					missing.length,
					output.candidateCount,
					JSON.stringify(failures),
					snapshotKey,
					sha256,
					status === 'partial' ? this.retryAfter(now, before.attempts) : null,
					runKey,
					this.source,
					this.scope
				)
		];
		if (status === 'complete') statements.push(this.advanceMarketPublication(runKey, leaseToken));
		if (events?.length)
			statements.push(...this.capturePublication(runKey, leaseToken, sha256, events));
		return this.finishAttempt(statements, runKey, leaseToken);
	}

	private capturePublication(
		runKey: string,
		leaseToken: string,
		snapshotHash: string,
		events: readonly SignalEvent[]
	): D1PreparedStatement[] {
		// Use the committed snapshot hash to fence competing finish requests using the same token.
		const gatedEvents = `FROM analysis_runs AS run, json_each(?1) AS event
			WHERE run.run_key = ?2 AND run.completion_token = ?3 AND run.snapshot_sha256 = ?4
				AND run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'
				AND run.status = 'complete' AND run.published_at IS NOT NULL`;
		const values = [JSON.stringify(events), runKey, leaseToken, snapshotHash];
		return [
			this.db
				.prepare(
					`INSERT INTO private_watchlist_signals (
					event_id, instrument_id, first_run_key, first_published_at, event_json,
					first_input_manifest_hash, first_session_date
				)
				SELECT json_extract(event.value, '$.event_id'), json_extract(event.value, '$.instrument_id'),
					run.run_key, run.published_at, event.value, run.input_manifest_hash, run.session_date
				${gatedEvents}
				ON CONFLICT (event_id) DO NOTHING`
				)
				.bind(...values),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_run_signals (run_key, event_id)
				SELECT run.run_key, json_extract(event.value, '$.event_id')
				${gatedEvents}
				ON CONFLICT (run_key, event_id) DO NOTHING`
				)
				.bind(...values)
		];
	}

	private async finishAttempt(
		statements: D1PreparedStatement[],
		runKey: string,
		leaseToken: string
	): Promise<AnalysisRun | null> {
		const select = this.completedAttempt(runKey, leaseToken);
		const results = await this.db.batch<RunRow>([...statements, select]);
		const row = results.at(-1)?.results[0];
		return row ? toRun(row) : null;
	}

	private advanceMarketPublication(runKey: string, leaseToken: string): D1PreparedStatement {
		return this.db
			.prepare(
				`INSERT INTO analysis_publications (source, scope, market, run_sequence)
				SELECT source, scope, market, sequence FROM analysis_runs
				WHERE run_key = ?1 AND completion_token = ?2 AND status = 'complete' AND source = ?3 AND scope = ?4
				ON CONFLICT (source, scope, market) DO UPDATE SET run_sequence = excluded.run_sequence
				WHERE (SELECT session_date, input_cutoff_at, sequence FROM analysis_runs
						WHERE sequence = excluded.run_sequence AND source = ?3 AND scope = ?4) >
					  (SELECT session_date, input_cutoff_at, sequence FROM analysis_runs
						WHERE sequence = analysis_publications.run_sequence AND source = ?3 AND scope = ?4)`
			)
			.bind(runKey, leaseToken, this.source, this.scope);
	}

	private snapshotKey(run: RunRow, sha256: string): string {
		const scope = this.scope === 'watchlist' ? 'private/watchlist/' : 'private/';
		const prefix = this.source === 'fixture' ? '' : scope;
		return `analysis/v${snapshotVersion}/${prefix}staged/${run.market}/${run.session_date}/${run.run_key}/${sha256}.json`;
	}

	private async readSnapshot(run: RunRow, key: string, sha256: string): Promise<TResult> {
		if (key !== this.snapshotKey(run, sha256)) {
			throw new AnalysisSnapshotIntegrityError('Batch snapshot key does not match its run');
		}
		const object = await this.bucket.get(key);
		if (!object) throw new AnalysisSnapshotIntegrityError('Batch snapshot is missing');
		const bytes = await object.arrayBuffer();
		if ((await digest(bytes)) !== sha256) {
			throw new AnalysisSnapshotIntegrityError('Batch snapshot checksum mismatch');
		}
		let snapshot: {
			version: number;
			runKey: string;
			result: TResult;
		};
		try {
			snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
		} catch (cause) {
			throw new AnalysisSnapshotIntegrityError('Invalid batch snapshot envelope', { cause });
		}
		if (
			snapshot?.version !== snapshotVersion ||
			snapshot.runKey !== run.run_key ||
			!Object.hasOwn(snapshot, 'result')
		) {
			throw new AnalysisSnapshotIntegrityError('Invalid batch snapshot envelope');
		}
		return snapshot.result;
	}

	async getResult(runKey: string): Promise<{ run: AnalysisRun; result: TResult } | null> {
		const row = await this.findRun(runKey);
		if (!row?.snapshot_key || !row.snapshot_sha256) return null;
		const result = await this.readSnapshot(row, row.snapshot_key, row.snapshot_sha256);
		return { run: toRun(row), result };
	}

	async getPublished(
		market: Market,
		sessionDate?: string
	): Promise<AnalysisPublished<TResult> | null> {
		const row = await this.db
			.prepare(
				`SELECT run.*, EXISTS (
				SELECT 1 FROM analysis_runs AS candidate
				WHERE candidate.source = run.source AND candidate.scope = run.scope AND candidate.market = run.market
					AND candidate.last_failed_at IS NOT NULL
					AND candidate.status != 'complete' AND (?2 IS NULL OR candidate.session_date = run.session_date)
					AND (candidate.session_date, candidate.input_cutoff_at, candidate.sequence) >
						(run.session_date, run.input_cutoff_at, run.sequence)
			) AS stale
			FROM analysis_runs AS run
			WHERE run.market = ?1 AND run.source = ?3 AND run.scope = ?4 AND ((?2 IS NULL AND run.sequence =
					(SELECT run_sequence FROM analysis_publications WHERE market = ?1 AND source = ?3 AND scope = ?4))
				OR (run.session_date = ?2 AND run.published_at IS NOT NULL))
			ORDER BY run.input_cutoff_at DESC, run.sequence DESC LIMIT 1`
			)
			.bind(market, sessionDate ?? null, this.source, this.scope)
			.first<RunRow & { stale: number }>();
		if (!row) return null;
		if (!row.snapshot_key || !row.snapshot_sha256 || !row.published_at) {
			throw new Error('Published batch run is missing snapshot metadata');
		}
		const result = await this.readSnapshot(row, row.snapshot_key, row.snapshot_sha256);
		return { run: toRun(row), result, publishedAt: row.published_at, stale: Boolean(row.stale) };
	}
}
