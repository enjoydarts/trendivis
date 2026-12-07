import type { Market } from '@trendivis/contracts';
import { MARKET_VAULT_FRESH_DURATION_MS, MARKET_VAULT_FRESH_SESSION_SQL } from '../market-vault.ts';
import type { PasskeySession } from '../passkeys.ts';
import { sha256 } from './artifacts.ts';
import type { AnalysisRunStatus } from './batch.ts';
import { privateRunOwnsArtifact } from './private-run-artifacts.ts';
import { AnalysisRequestError } from './workspace.ts';

export interface PrivateRetentionTarget {
	runKey: string;
	scope: 'default' | 'watchlist';
	instrumentId?: string;
}

export interface PrivateRetentionStatus {
	state: 'pending' | 'complete' | 'metadata_only';
	requestedAt: string;
	completedAt: string | null;
	cleanedKeys: number;
	guardedKeys: number;
	lastError: boolean;
}

export interface PrivateRetentionPreview {
	runKey: string;
	market: Market;
	sessionDate: string;
	runStatus: AnalysisRunStatus;
	attempts: number;
	finishedAt: string | null;
	canPurge: boolean;
	reason: 'not_terminal' | 'published' | 'protected' | null;
	covered: boolean;
	confirmation: string;
	previewHash: string | null;
	retention: PrivateRetentionStatus | null;
}

interface CheckedTarget extends PrivateRetentionTarget {
	instrumentHash: string | null;
}

interface LiveRun {
	market: Market;
	session_date: string;
	run_sequence: number;
	run_status: AnalysisRunStatus;
	attempts: number;
	finished_at: string | null;
	covered: number;
	published: number;
	protected: number;
}

interface Tombstone extends Omit<LiveRun, 'published' | 'protected'> {
	preview_hash: string;
	state: PrivateRetentionStatus['state'];
	requested_at: string;
	completed_at: string | null;
	sweep_after_key: string | null;
	cleaned_keys: number;
	guarded_keys: number;
	last_error: number;
}

interface RetentionBucket {
	put(
		key: string,
		bytes: Uint8Array<ArrayBuffer>,
		options: { customMetadata: Record<string, string> }
	): Promise<{ size: number } | null>;
	delete(keys: string[]): Promise<void>;
}

interface RemovalKey {
	artifact_key: string;
	guarded: number;
}

const digest = /^[0-9a-f]{64}$/;
const instrument = /^[a-zA-Z0-9:._-]{1,250}$/;
const encoder = new TextEncoder();
const pageSize = 8;
const leaseMs = 60_000;
const ownerGuardMarker = { retention: 'pending-write-fence' };

const sourceFilter = `r.run_key = ?1 AND r.scope = ?2 AND r.source = 'private'
	AND ((?2 = 'watchlist' AND r.market = 'JP')
	OR (?2 = 'default' AND r.eligible_count = 1 AND r.eligible_ids_json = ?3))`;
const published = `(r.published_at IS NOT NULL OR EXISTS (
	SELECT 1 FROM analysis_publications p WHERE p.source = r.source AND p.scope = r.scope
	AND p.market = r.market AND p.run_sequence = r.sequence))`;
const protectedRun = `(
	EXISTS (SELECT 1 FROM private_watchlist_signals WHERE first_run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM private_watchlist_run_signals WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM private_watchlist_outcome_entries WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM private_watchlist_publication_witnesses WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM watchlist_publication_headers WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM private_research_reviews WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM analysis_research WHERE run_key = r.run_key)
	OR EXISTS (SELECT 1 FROM analysis_backtests WHERE run_key = r.run_key)
)`;
const runProjection = `r.market, r.session_date, r.sequence AS run_sequence, r.status AS run_status,
	r.attempts,r.finished_at,c.run_key IS NOT NULL AS covered`;
const tombstoneFilter = 'run_key = ?1 AND scope = ?2 AND instrument_hash IS ?3';

function notFound(): never {
	throw new AnalysisRequestError(
		404,
		'private_retention_not_found',
		'Private analysis run not found'
	);
}

function changed(): never {
	throw new AnalysisRequestError(
		409,
		'private_retention_changed',
		'Review the current removal preview'
	);
}

function freshRequired(): never {
	throw new AnalysisRequestError(
		401,
		'fresh_passkey_required',
		'Sign in again before removing a run'
	);
}

function confirmationFor(runKey: string) {
	return `PURGE ${runKey}`;
}

function retainStatus(row: Tombstone): PrivateRetentionStatus {
	return {
		state: row.state,
		requestedAt: row.requested_at,
		completedAt: row.completed_at,
		cleanedKeys: row.cleaned_keys,
		guardedKeys: row.guarded_keys,
		lastError: row.last_error === 1
	};
}

function blockedRun(row: LiveRun): PrivateRetentionPreview['reason'] {
	if (row.published || row.run_status === 'complete') return 'published';
	if (row.run_status !== 'failed' && row.run_status !== 'partial') return 'not_terminal';
	return row.protected ? 'protected' : null;
}

async function checkTarget(target: PrivateRetentionTarget): Promise<CheckedTarget | null> {
	const { runKey, scope, instrumentId } = target;
	if (
		typeof runKey !== 'string' ||
		digest.exec(runKey)?.[0] !== runKey ||
		(scope === 'watchlist' && instrumentId !== undefined) ||
		(scope === 'default' &&
			(!instrumentId || instrument.exec(instrumentId)?.[0] !== instrumentId)) ||
		(scope !== 'default' && scope !== 'watchlist')
	) {
		return null;
	}
	return {
		...target,
		instrumentHash: instrumentId ? await sha256(encoder.encode(instrumentId)) : null
	};
}

function getPreviewHash(target: CheckedTarget, row: LiveRun) {
	return sha256(
		encoder.encode(
			JSON.stringify([
				'private-retention-v1',
				target.runKey,
				target.scope,
				target.instrumentHash,
				row.market,
				row.session_date,
				row.run_sequence,
				row.run_status,
				row.attempts,
				row.finished_at,
				row.covered
			])
		)
	);
}

export class PrivateAnalysisRetention {
	private readonly db: D1Database;
	private readonly bucket: RetentionBucket;
	private readonly now: () => number;

	constructor(db: D1Database, bucket: RetentionBucket, now = Date.now) {
		this.db = db;
		this.bucket = bucket;
		this.now = now;
	}

	private clock(bound: string): string {
		return this.now === Date.now ? `max(${bound}, strftime('%Y-%m-%dT%H:%M:%fZ','now'))` : bound;
	}

	private loadRun(target: CheckedTarget) {
		return this.db
			.prepare(
				`SELECT ${runProjection}, ${published} AS published, ${protectedRun} AS protected
			FROM analysis_runs r LEFT JOIN private_analysis_artifact_coverage c USING (run_key)
			WHERE ${sourceFilter}`
			)
			.bind(target.runKey, target.scope, JSON.stringify([target.instrumentId ?? null]));
	}

	private loadTombstone(target: CheckedTarget) {
		return this.db
			.prepare(`SELECT * FROM private_analysis_retention_tombstones WHERE ${tombstoneFilter}`)
			.bind(target.runKey, target.scope, target.instrumentHash);
	}

	private fresh(session: PasskeySession) {
		return this.db
			.prepare(MARKET_VAULT_FRESH_SESSION_SQL)
			.bind(session.tokenHash, MARKET_VAULT_FRESH_DURATION_MS);
	}

	async preview(target: PrivateRetentionTarget): Promise<PrivateRetentionPreview | null> {
		const checked = await checkTarget(target);
		if (!checked) return null;
		const [removed, live] = await this.db.batch<Tombstone | LiveRun>([
			this.loadTombstone(checked),
			this.loadRun(checked)
		]);
		const tombstone = removed.results[0] as Tombstone | undefined;
		const current = live.results[0] as LiveRun | undefined;
		const row = tombstone ?? current;
		if (!row) return null;
		const reason = current && !tombstone ? blockedRun(current) : null;
		return {
			runKey: checked.runKey,
			market: row.market,
			sessionDate: row.session_date,
			runStatus: row.run_status,
			attempts: row.attempts,
			finishedAt: row.finished_at,
			canPurge: Boolean(current && !tombstone && !reason),
			reason,
			covered: row.covered === 1,
			confirmation: confirmationFor(checked.runKey),
			previewHash:
				tombstone?.preview_hash ??
				(current && !reason ? await getPreviewHash(checked, current) : null),
			retention: tombstone ? retainStatus(tombstone) : null
		};
	}

	async begin(
		target: PrivateRetentionTarget,
		{ previewHash, confirmation }: { previewHash: string; confirmation: string },
		session: PasskeySession
	): Promise<PrivateRetentionStatus> {
		const checked = await checkTarget(target);
		if (!checked) return notFound();
		if (
			confirmation !== confirmationFor(checked.runKey) ||
			typeof previewHash !== 'string' ||
			digest.exec(previewHash)?.[0] !== previewHash
		)
			throw new AnalysisRequestError(
				400,
				'private_retention_confirmation',
				'Enter the exact run confirmation'
			);

		const [removed, live, authorized] = await this.db.batch<Tombstone | LiveRun>([
			this.loadTombstone(checked),
			this.loadRun(checked),
			this.fresh(session)
		]);
		if (!authorized.results.length) return freshRequired();
		const tombstone = removed.results[0] as Tombstone | undefined;
		if (tombstone)
			return tombstone.preview_hash === previewHash ? retainStatus(tombstone) : changed();
		const current = live.results[0] as LiveRun | undefined;
		if (!current) return notFound();
		if (blockedRun(current) || previewHash !== (await getPreviewHash(checked, current)))
			return changed();

		const requested = this.clock('?12');
		const [inserted, , , saved, stillFresh] = await this.db.batch<Tombstone>([
			this.db
				.prepare(
					`INSERT INTO private_analysis_retention_tombstones (
				run_key,scope,market,session_date,instrument_hash,run_sequence,run_status,
				attempts,finished_at,preview_hash,covered,state,requested_at,completed_at
			)
			SELECT r.run_key,r.scope,r.market,r.session_date,?4,r.sequence,r.status,r.attempts,
				r.finished_at,?5,?11,CASE WHEN ?11 = 1 THEN 'pending' ELSE 'metadata_only' END,
				${requested},CASE WHEN ?11 = 0 THEN ${requested} END
			FROM analysis_runs r LEFT JOIN private_analysis_artifact_coverage c USING (run_key)
			WHERE ${sourceFilter} AND r.sequence = ?6 AND r.status = ?7 AND r.attempts = ?8
				AND r.finished_at IS ?9 AND r.session_date = ?10 AND r.market = ?13
				AND (c.run_key IS NOT NULL) = ?11 AND NOT ${published} AND NOT ${protectedRun}
				AND EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
			ON CONFLICT (run_key) DO NOTHING`
				)
				.bind(
					checked.runKey,
					checked.scope,
					JSON.stringify([checked.instrumentId ?? null]),
					checked.instrumentHash,
					previewHash,
					current.run_sequence,
					current.run_status,
					current.attempts,
					current.finished_at,
					current.session_date,
					current.covered,
					new Date(this.now()).toISOString(),
					current.market,
					session.tokenHash,
					MARKET_VAULT_FRESH_DURATION_MS
				),
			this.db
				.prepare(
					`INSERT INTO private_analysis_retention_guards (run_key,artifact_key)
				SELECT DISTINCT t.run_key,i.artifact_key FROM private_analysis_retention_tombstones t
				JOIN analysis_runs r ON r.run_key = t.run_key AND r.sequence = t.run_sequence
				JOIN private_analysis_artifact_intents i ON i.run_key = t.run_key
				WHERE t.run_key = ? AND t.preview_hash = ? AND t.covered = 1 AND i.settled_at IS NULL
				ON CONFLICT DO NOTHING`
				)
				.bind(checked.runKey, previewHash),
			this.db
				.prepare(
					`DELETE FROM analysis_runs WHERE source = 'private' AND scope = ?2 AND run_key = ?1
				AND sequence = (SELECT run_sequence FROM private_analysis_retention_tombstones
					WHERE ${tombstoneFilter} AND preview_hash = ?4)`
				)
				.bind(checked.runKey, checked.scope, checked.instrumentHash, previewHash),
			this.loadTombstone(checked),
			this.fresh(session)
		]);
		if (!inserted.meta.changes && !stillFresh.results.length) return freshRequired();
		const row = saved.results[0];
		return row?.preview_hash === previewHash ? retainStatus(row) : changed();
	}

	async advance(
		target: PrivateRetentionTarget,
		session: PasskeySession
	): Promise<PrivateRetentionStatus> {
		const checked = await checkTarget(target);
		if (!checked) return notFound();
		const leaseToken = crypto.randomUUID();
		const now = this.clock('?5');
		const expires = `strftime('%Y-%m-%dT%H:%M:%fZ', ${now}, '+${leaseMs / 1000} seconds')`;
		const [leased, saved, authorized] = await this.db.batch<Tombstone>([
			this.db
				.prepare(
					`UPDATE private_analysis_retention_tombstones
				SET lease_token = ?4, lease_expires_at = ${expires}
				WHERE ${tombstoneFilter} AND state = 'pending'
				AND (lease_token IS NULL OR lease_expires_at <= ${now})
				AND EXISTS (${MARKET_VAULT_FRESH_SESSION_SQL})
				RETURNING *`
				)
				.bind(
					checked.runKey,
					checked.scope,
					checked.instrumentHash,
					leaseToken,
					new Date(this.now()).toISOString(),
					session.tokenHash,
					MARKET_VAULT_FRESH_DURATION_MS
				),
			this.loadTombstone(checked),
			this.fresh(session)
		]);
		const row = leased.results[0];
		if (!row) {
			if (!authorized.results.length) return freshRequired();
			if (saved.results[0]) return retainStatus(saved.results[0]);
			if (await this.loadRun(checked).first()) {
				throw new AnalysisRequestError(
					409,
					'private_retention_not_started',
					'Confirm the removal preview first'
				);
			}
			return notFound();
		}
		return this.sweep(checked, row, leaseToken);
	}

	private async sweep(target: CheckedTarget, row: Tombstone, leaseToken: string) {
		try {
			const { results } = await this.db
				.prepare(
					`SELECT i.artifact_key,
				EXISTS (SELECT 1 FROM private_analysis_retention_guards g
					WHERE g.run_key = i.run_key AND g.artifact_key = i.artifact_key) AS guarded
				FROM private_analysis_artifact_intents i
				WHERE i.run_key = ?1 AND i.artifact_key > ?2
				GROUP BY i.artifact_key ORDER BY i.artifact_key LIMIT ?3`
				)
				.bind(target.runKey, row.sweep_after_key ?? '', pageSize + 1)
				.all<RemovalKey>();
			const page = results.slice(0, pageSize);
			if (
				page.some(
					({ artifact_key }) =>
						!privateRunOwnsArtifact(artifact_key, {
							runKey: target.runKey,
							scope: target.scope,
							market: row.market,
							sessionDate: row.session_date
						})
				)
			)
				throw new Error('Private retention contains an invalid artifact reference');

			const guards = page.filter(({ guarded }) => guarded === 1);
			const deletes = page
				.filter(({ guarded }) => guarded === 0)
				.map(({ artifact_key }) => artifact_key);
			if (deletes.length) await this.bucket.delete(deletes);
			for (const { artifact_key } of guards) {
				const saved = await this.bucket.put(artifact_key, new Uint8Array(), {
					customMetadata: ownerGuardMarker
				});
				if (!saved || saved.size !== 0)
					throw new Error('Private artifact guard write was not acknowledged');
			}
			const complete = results.length <= pageSize;
			await this.db
				.prepare(
					`UPDATE private_analysis_retention_tombstones
				SET sweep_after_key = ?3, cleaned_keys = cleaned_keys + ?4, guarded_keys = guarded_keys + ?5,
					state = CASE WHEN ?6 = 1 THEN 'complete' ELSE 'pending' END,
					completed_at = CASE WHEN ?6 = 1 THEN ${this.clock('?7')} END,
					lease_token = NULL, lease_expires_at = NULL, last_error = 0
				WHERE run_key = ?1 AND lease_token = ?2 AND state = 'pending'
					AND sweep_after_key IS ?8 AND lease_expires_at > ${this.clock('?7')}`
				)
				.bind(
					target.runKey,
					leaseToken,
					page.at(-1)?.artifact_key ?? row.sweep_after_key,
					page.length,
					guards.length,
					Number(complete),
					new Date(this.now()).toISOString(),
					row.sweep_after_key
				)
				.run();
		} catch {
			await this.db
				.prepare(
					`UPDATE private_analysis_retention_tombstones
				SET lease_token = NULL, lease_expires_at = NULL, last_error = 1
				WHERE run_key = ? AND lease_token = ? AND state = 'pending'`
				)
				.bind(target.runKey, leaseToken)
				.run();
		}
		const current = await this.loadTombstone(target).first<Tombstone>();
		if (!current) return notFound();
		return retainStatus(current);
	}
}
