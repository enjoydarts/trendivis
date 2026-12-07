import type { Market, SignalEvent } from '@trendivis/contracts';
import { privateRunArtifactBucket, PrivateRunArtifactLeaseError } from './private-run-artifacts.ts';
import { PrivateWatchlistAvailability } from './private-watchlist-availability.ts';
import { AnalysisRequestError } from './workspace.ts';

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

export interface WatchlistCompactPublicationDescriptor {
	format: 'watchlist-indexed-v1';
	manifestHash: string;
	partCount: number;
}

export interface AnalysisCompactBatchResult {
	manifestHash: string;
	partCount: number;
	candidateCount: number;
	result: WatchlistCompactPublicationDescriptor;
}

export interface WatchlistCompactPartialDescriptor {
	format: 'watchlist-partial-v1';
	manifestHash: string;
	partCount: number;
	attempt: number;
}

export interface AnalysisCompactPartialBatchResult {
	manifestHash: string;
	partCount: number;
	result: WatchlistCompactPartialDescriptor;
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
const publicationEventBindingLimit = 512 * 1024;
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

function* publicationEventPayloads(events: readonly SignalEvent[]) {
	const encoder = new TextEncoder();
	let group: string[] = [];
	let bytes = 2; // The opening and closing brackets.
	for (const event of events) {
		const serialized = JSON.stringify(event);
		const size = encoder.encode(serialized).byteLength;
		if (size + 2 > publicationEventBindingLimit) {
			throw new Error('Publication event exceeds the D1 binding budget');
		}
		if (bytes + 1 + size > publicationEventBindingLimit && group.length) {
			yield `[${group.join(',')}]`;
			group = [];
			bytes = 2;
		}
		bytes += size + (group.length ? 1 : 0);
		group.push(serialized);
	}
	if (group.length) yield `[${group.join(',')}]`;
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
		try {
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
		} catch (cause) {
			if (
				this.source === 'private' &&
				cause instanceof Error &&
				cause.message.includes('private_run_purged')
			) {
				throw new AnalysisRequestError(
					409,
					'private_run_purged',
					'This private analysis run was removed'
				);
			}
			throw cause;
		}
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

	async retry(
		runKey: string,
		{ expectedAttempt }: { expectedAttempt?: number } = {}
	): Promise<AnalysisRun | null> {
		if (expectedAttempt !== undefined && !positiveInteger(expectedAttempt)) {
			throw new Error('Invalid expected analysis attempt');
		}
		const row = await this.db
			.prepare(
				`UPDATE analysis_runs SET status = 'queued', completion_token = NULL
			WHERE run_key = ?1 AND status IN ('partial', 'failed') AND retry_after_at IS NOT NULL
				AND attempts < ?2 AND source = ?3 AND scope = ?4 AND (?5 IS NULL OR attempts = ?5)
			RETURNING *`
			)
			.bind(runKey, this.maxAttempts, this.source, this.scope, expectedAttempt ?? null)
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
		return row ? this.confirmPublication(row) : null;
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
		if (before.completion_token === leaseToken) return this.confirmPublication(before);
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
		const snapshotKey = await this.storeSnapshot(before, leaseToken, bytes, sha256);
		if (!snapshotKey) return this.finishAttempt([], runKey, leaseToken);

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
			statements.push(
				...this.capturePublication(runKey, leaseToken, sha256, events),
				this.indexOutcomes(runKey, leaseToken, sha256)
			);
		return this.finishAttempt(statements, runKey, leaseToken);
	}

	async finishCompact(
		runKey: string,
		leaseToken: string,
		output: AnalysisCompactBatchResult
	): Promise<AnalysisRun | null> {
		if (this.source !== 'private' || this.scope !== 'watchlist') return null;
		const before = await this.findRun(runKey);
		if (before?.market !== 'JP') return null;
		const { manifestHash, partCount, candidateCount, result } = output;
		if (
			manifestHash !== before.input_manifest_hash ||
			!Number.isSafeInteger(partCount) ||
			partCount < 1 ||
			partCount > 800 ||
			!Number.isSafeInteger(candidateCount) ||
			candidateCount < 0 ||
			candidateCount > before.eligible_count ||
			result?.format !== 'watchlist-indexed-v1' ||
			result.manifestHash !== manifestHash ||
			result.partCount !== partCount
		)
			throw new Error('Invalid compact watchlist publication descriptor');

		const descriptor: WatchlistCompactPublicationDescriptor = {
			format: result.format,
			manifestHash,
			partCount
		};
		const bytes = encode({ version: snapshotVersion, runKey, result: descriptor });
		const sha256 = await digest(bytes);
		if (before.completion_token === leaseToken) {
			return before.status === 'complete' &&
				before.snapshot_sha256 === sha256 &&
				before.candidate_count === candidateCount
				? this.confirmPublication(before)
				: null;
		}
		if (!this.ownsLease(before, leaseToken, isoAt(this.now()))) return null;
		const snapshotKey = await this.storeSnapshot(before, leaseToken, bytes, sha256);
		if (!snapshotKey)
			return this.finishAttempt([], runKey, leaseToken, { snapshotHash: sha256, candidateCount });
		const at = isoAt(this.now());
		const publicationTime = this.useDatabasePublicationClock
			? "max(?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
			: '?3';
		const update = this.db
			.prepare(
				`UPDATE analysis_runs AS run SET status = 'complete', lease_token = NULL, lease_expires_at = NULL,
				completion_token = ?2, finished_at = ?3, published_at = ${publicationTime},
				completed_count = eligible_count, failed_count = 0, candidate_count = ?4, failures_json = '{}',
				snapshot_key = ?5, snapshot_sha256 = ?6, retry_after_at = NULL
			WHERE run_key = ?1 AND status = 'active' AND lease_token = ?2 AND lease_expires_at > ${publicationTime}
				AND source = 'private' AND scope = 'watchlist' AND market = 'JP' AND input_manifest_hash = ?7
				AND EXISTS (
					SELECT 1 FROM watchlist_publication_headers AS header
					JOIN watchlist_ranking_indexes AS ranking USING (run_key)
					WHERE header.run_key = run.run_key AND header.manifest_sha256 = run.input_manifest_hash
						AND header.included_count = run.eligible_count AND ranking.part_count = ?8
						AND ranking.candidate_count = ?4
				) AND ?8 = (
					SELECT count(*) FROM watchlist_staged_event_parts AS part
					JOIN watchlist_ranked_parts AS ranked USING (run_key, part_index, artifact_sha256)
					JOIN watchlist_ranking_parts AS ranking USING (run_key, part_index, artifact_sha256)
					JOIN watchlist_publication_parts AS metadata USING (run_key, part_index, artifact_sha256)
					WHERE part.run_key = run.run_key AND part.part_index < ?8 AND part.event_count = (
						SELECT count(*) FROM watchlist_staged_events AS event
						WHERE event.run_key = part.run_key AND event.part_index = part.part_index
					)
				) AND NOT EXISTS (
					SELECT 1 FROM watchlist_staged_event_parts WHERE run_key = run.run_key AND part_index >= ?8
				)`
			)
			.bind(runKey, leaseToken, at, candidateCount, snapshotKey, sha256, manifestHash, partCount);
		return this.finishAttempt(
			[
				update,
				this.advanceMarketPublication(runKey, leaseToken),
				...this.captureStagedEvents(runKey, leaseToken, sha256),
				this.indexOutcomes(runKey, leaseToken, sha256)
			],
			runKey,
			leaseToken,
			{ snapshotHash: sha256, candidateCount }
		);
	}

	async finishCompactPartial(
		runKey: string,
		leaseToken: string,
		output: AnalysisCompactPartialBatchResult
	): Promise<AnalysisRun | null> {
		if (this.source !== 'private' || this.scope !== 'watchlist') return null;
		const before = await this.findRun(runKey);
		if (before?.market !== 'JP') return null;
		const { manifestHash, partCount, result } = output;
		const replay = before.completion_token === leaseToken;
		if (!replay && !this.ownsLease(before, leaseToken, isoAt(this.now()))) return null;
		if (
			manifestHash !== before.input_manifest_hash ||
			!Number.isSafeInteger(partCount) ||
			partCount < 1 ||
			partCount > 800 ||
			result?.format !== 'watchlist-partial-v1' ||
			result.manifestHash !== manifestHash ||
			result.partCount !== partCount ||
			result.attempt !== before.attempts
		)
			throw new Error('Invalid compact watchlist partial descriptor');

		const descriptor: WatchlistCompactPartialDescriptor = {
			format: result.format,
			manifestHash,
			partCount,
			attempt: result.attempt
		};
		const bytes = encode({ version: snapshotVersion, runKey, result: descriptor });
		const sha256 = await digest(bytes);
		if (replay)
			return before.status === 'partial' && before.snapshot_sha256 === sha256
				? toRun(before)
				: null;

		const snapshotKey = await this.storeSnapshot(before, leaseToken, bytes, sha256);
		if (!snapshotKey) {
			const completed = await this.completedAttempt(runKey, leaseToken).first<RunRow>();
			return completed?.status === 'partial' && completed.snapshot_sha256 === sha256
				? toRun(completed)
				: null;
		}
		const now = this.now();
		const retryAt = this.retryAfter(now, before.attempts);
		const retryDelay = retryAt === null ? null : Date.parse(retryAt) - now;
		const closedAt = this.useDatabasePublicationClock
			? "max(?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
			: '?3';
		const update = this.db
			.prepare(
				`WITH active AS MATERIALIZED (
					SELECT run_key, attempts, eligible_count, eligible_ids_json FROM analysis_runs
					WHERE run_key = ?1 AND source = 'private' AND scope = 'watchlist' AND market = 'JP'
						AND status = 'active' AND lease_token = ?2 AND lease_expires_at > ${closedAt}
						AND input_manifest_hash = ?6 AND attempts = ?8 AND eligible_count BETWEEN 1 AND 4000
				), receipts AS MATERIALIZED (
					SELECT receipt.* FROM active JOIN watchlist_chunk_results AS receipt USING (run_key)
					WHERE receipt.attempt <= active.attempts AND (receipt.failed = 0 OR receipt.attempt = active.attempts)
				), summaries AS MATERIALIZED (
					SELECT summary.* FROM receipts
					JOIN watchlist_receipt_outcome_summaries AS summary USING (run_key, part_index, attempt, artifact_sha256)
					WHERE receipts.failed = (summary.failed_count > 0)
				), outcomes AS MATERIALIZED (
					SELECT outcome.part_index, outcome.attempt, outcome.instrument_id, outcome.failure_reason
					FROM summaries JOIN watchlist_receipt_instrument_outcomes AS outcome USING (run_key, part_index, attempt)
				), part_counts AS (
					SELECT part_index, attempt, count(*) AS members, count(failure_reason) AS failures
					FROM outcomes GROUP BY part_index, attempt
				), coverage AS (
					SELECT count(*) AS parts, count(DISTINCT part_index) AS distinct_parts,
						min(part_index) AS first_part, max(part_index) AS last_part FROM receipts
				), counts AS (
					SELECT count(*) AS members, count(DISTINCT instrument_id) AS distinct_members,
						count(failure_reason) AS failures,
						json_group_object(instrument_id, failure_reason)
							FILTER (WHERE failure_reason IS NOT NULL) AS reasons FROM outcomes
				), ready AS (
					SELECT active.run_key, counts.members - counts.failures AS completed,
						counts.failures, counts.reasons FROM active, coverage, counts
					WHERE coverage.parts = ?7 AND coverage.distinct_parts = ?7
						AND coverage.first_part = 0 AND coverage.last_part = ?7 - 1
						AND (
							SELECT count(*) FROM summaries JOIN part_counts USING (part_index, attempt)
							WHERE summaries.member_count = part_counts.members AND summaries.failed_count = part_counts.failures
						) = ?7
						AND counts.members = active.eligible_count AND counts.distinct_members = active.eligible_count
						AND counts.failures > 0 AND NOT EXISTS (
							SELECT instrument_id FROM outcomes
							EXCEPT SELECT value FROM json_each(active.eligible_ids_json)
						)
				)
				UPDATE analysis_runs SET status = 'partial', lease_token = NULL, lease_expires_at = NULL,
					completion_token = ?2, finished_at = ${closedAt}, last_failed_at = ${closedAt}, published_at = NULL,
					completed_count = ready.completed, failed_count = ready.failures, candidate_count = 0,
					failures_json = ready.reasons, snapshot_key = ?4, snapshot_sha256 = ?5,
					retry_after_at = strftime('%Y-%m-%dT%H:%M:%fZ', ${closedAt}, (?9 / 1000.0) || ' seconds')
				FROM ready WHERE analysis_runs.run_key = ready.run_key`
			)
			.bind(
				runKey,
				leaseToken,
				isoAt(now),
				snapshotKey,
				sha256,
				manifestHash,
				partCount,
				descriptor.attempt,
				retryDelay
			);
		const select = this.db
			.prepare(
				`SELECT * FROM analysis_runs WHERE run_key = ?1 AND completion_token = ?2
				AND snapshot_sha256 = ?3 AND status = 'partial'
				AND source = 'private' AND scope = 'watchlist' AND market = 'JP'`
			)
			.bind(runKey, leaseToken, sha256);
		const [, settled] = await this.db.batch<RunRow>([update, select]);
		const row = settled.results[0];
		return row ? toRun(row) : null;
	}

	private captureStagedEvents(runKey: string, leaseToken: string, snapshotHash: string) {
		const events = `FROM analysis_runs AS run JOIN watchlist_staged_events AS event USING (run_key)
			WHERE ${this.publishedSnapshot}`;
		const args = [runKey, leaseToken, snapshotHash];
		return [
			this.db
				.prepare(
					`INSERT INTO private_watchlist_signals (
					event_id, instrument_id, first_run_key, first_published_at, event_json,
					first_input_manifest_hash, first_session_date
				)
				SELECT event.event_id, event.instrument_id, run.run_key, run.published_at, event.event_json,
					run.input_manifest_hash, run.session_date
				${events} ON CONFLICT (event_id) DO NOTHING`
				)
				.bind(...args),
			this.db
				.prepare(
					`INSERT INTO private_watchlist_run_signals (run_key, event_id)
				SELECT run.run_key, event.event_id ${events}
				ON CONFLICT (run_key, event_id) DO NOTHING`
				)
				.bind(...args)
		];
	}

	private readonly publishedSnapshot = `run.run_key = ?1 AND run.completion_token = ?2 AND run.snapshot_sha256 = ?3
		AND run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'
		AND run.status = 'complete' AND run.published_at IS NOT NULL`;

	private indexOutcomes(
		runKey: string,
		leaseToken: string,
		snapshotHash: string
	): D1PreparedStatement {
		return this.db
			.prepare(
				`INSERT INTO private_watchlist_outcome_entries (run_key, instrument_id, event_id)
			SELECT link.run_key, signal.instrument_id, link.event_id
			FROM analysis_runs AS run JOIN private_watchlist_run_signals AS link USING (run_key)
			JOIN private_watchlist_signals AS signal ON signal.event_id = link.event_id
			WHERE ${this.publishedSnapshot}
			ON CONFLICT (run_key, event_id) DO NOTHING`
			)
			.bind(runKey, leaseToken, snapshotHash);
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
		const insertSignals = this.db.prepare(
			`INSERT INTO private_watchlist_signals (
				event_id, instrument_id, first_run_key, first_published_at, event_json,
				first_input_manifest_hash, first_session_date
			)
			SELECT json_extract(event.value, '$.event_id'), json_extract(event.value, '$.instrument_id'),
				run.run_key, run.published_at, event.value, run.input_manifest_hash, run.session_date
			${gatedEvents}
			ON CONFLICT (event_id) DO NOTHING`
		);
		const insertLinks = this.db.prepare(
			`INSERT INTO private_watchlist_run_signals (run_key, event_id)
			SELECT run.run_key, json_extract(event.value, '$.event_id')
			${gatedEvents}
			ON CONFLICT (run_key, event_id) DO NOTHING`
		);
		const statements: D1PreparedStatement[] = [];
		for (const payload of publicationEventPayloads(events)) {
			const values = [payload, runKey, leaseToken, snapshotHash];
			statements.push(insertSignals.bind(...values), insertLinks.bind(...values));
		}
		return statements;
	}

	private async finishAttempt(
		statements: D1PreparedStatement[],
		runKey: string,
		leaseToken: string,
		compact?: { snapshotHash: string; candidateCount: number }
	): Promise<AnalysisRun | null> {
		const select =
			compact === undefined
				? this.completedAttempt(runKey, leaseToken)
				: this.db
						.prepare(
							`SELECT * FROM analysis_runs AS run WHERE ${this.publishedSnapshot}
							AND run.candidate_count = ?4`
						)
						.bind(runKey, leaseToken, compact.snapshotHash, compact.candidateCount);
		const results = await this.db.batch<RunRow>([...statements, select]);
		const row = results.at(-1)?.results[0];
		return row ? this.confirmPublication(row) : null;
	}

	private async confirmPublication(row: RunRow): Promise<AnalysisRun> {
		if (
			row.status === 'complete' &&
			this.source === 'private' &&
			this.scope === 'watchlist' &&
			row.market === 'JP'
		) {
			await new PrivateWatchlistAvailability(this.db, this.now)
				.publication(row.run_key)
				.catch(() => {
					console.warn({ event: 'watchlist_publication_witness_failed' });
				});
		}
		return toRun(row);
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

	artifactBucket<T extends Pick<AnalysisSnapshotBucket, 'put'>>(
		bucket: T,
		runKey: string,
		leaseToken: string
	): T {
		return this.source === 'private'
			? privateRunArtifactBucket(
					this.db,
					bucket,
					runKey,
					leaseToken,
					this.useDatabasePublicationClock ? undefined : this.now
				)
			: bucket;
	}

	private async storeSnapshot(
		run: RunRow,
		leaseToken: string,
		bytes: ArrayBuffer,
		sha256: string
	): Promise<string | null> {
		const snapshotKey = this.snapshotKey(run, sha256);
		let saved: object | null;
		try {
			saved = await this.artifactBucket(this.bucket, run.run_key, leaseToken).put(
				snapshotKey,
				bytes,
				{
					sha256,
					onlyIf: { etagDoesNotMatch: '*' },
					httpMetadata: { contentType: 'application/json' }
				}
			);
		} catch (error) {
			if (error instanceof PrivateRunArtifactLeaseError) return null;
			throw error;
		}
		if (!saved) {
			try {
				await this.readSnapshot(run, snapshotKey, sha256);
			} catch (error) {
				if (this.source === 'private' && error instanceof AnalysisSnapshotIntegrityError) {
					const current = await this.findRun(run.run_key);
					if (!current || !this.ownsLease(current, leaseToken, isoAt(this.now()))) return null;
				}
				throw error;
			}
		}
		return snapshotKey;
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

	private async publishedRow(market: Market, sessionDate?: string, runKey?: string) {
		return this.db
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
			WHERE run.market = ?1 AND run.source = ?3 AND run.scope = ?4 AND (
				(?5 IS NOT NULL AND run.run_key = ?5 AND run.status = 'complete' AND run.published_at IS NOT NULL
					AND (?2 IS NULL OR run.session_date = ?2))
				OR (?5 IS NULL AND ((?2 IS NULL AND run.sequence =
					(SELECT run_sequence FROM analysis_publications WHERE market = ?1 AND source = ?3 AND scope = ?4))
					OR (run.session_date = ?2 AND run.published_at IS NOT NULL))))
			ORDER BY run.input_cutoff_at DESC, run.sequence DESC LIMIT 1`
			)
			.bind(market, sessionDate ?? null, this.source, this.scope, runKey ?? null)
			.first<RunRow & { stale: number }>();
	}

	async getPublishedReference(market: Market, sessionDate?: string, runKey?: string) {
		const row = await this.publishedRow(market, sessionDate, runKey);
		if (!row) return null;
		if (!row.snapshot_key || !row.snapshot_sha256 || !row.published_at) {
			throw new AnalysisSnapshotIntegrityError('Published batch run is missing snapshot metadata');
		}
		return { run: toRun(row), publishedAt: row.published_at, stale: Boolean(row.stale) };
	}

	async getPublished(
		market: Market,
		sessionDate?: string
	): Promise<AnalysisPublished<TResult> | null> {
		const row = await this.publishedRow(market, sessionDate);
		if (!row) return null;
		if (!row.snapshot_key || !row.snapshot_sha256 || !row.published_at) {
			throw new Error('Published batch run is missing snapshot metadata');
		}
		const result = await this.readSnapshot(row, row.snapshot_key, row.snapshot_sha256);
		return { run: toRun(row), result, publishedAt: row.published_at, stale: Boolean(row.stale) };
	}
}
