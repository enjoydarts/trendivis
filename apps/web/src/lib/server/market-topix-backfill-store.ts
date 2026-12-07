import { isProviderSession } from '@trendivis/providers';
import type { MarketDailyScanMode } from './market-daily-scans.ts';

const totalSessions = 301;
const ttl = 30 * 60_000;
const modes = ['fixture', 'live'] as const;
const kinds = ['bootstrap', 'roll_forward', 'repair'] as const;
const reasons = [
	'budget',
	'rate_limited',
	'daily_priority',
	'provider_denied',
	'provider_error',
	'authentication',
	'not_configured',
	'invalid_response',
	'no_rows',
	'missing_sessions',
	'verification_failed',
	'storage_error',
	'verification_pending'
] as const;
const terminal = "('complete','missing','failed')";
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hashPattern = /^[0-9a-f]{64}$/;

export type TopixBackfillReason = (typeof reasons)[number];
type Kind = (typeof kinds)[number];
export interface TopixBackfillWindowInput {
	from: string;
	to: string;
	sessionDates: readonly string[];
	verifyOnly?: boolean;
}

export interface TopixBackfillInput {
	mode: MarketDailyScanMode;
	kind: Kind;
	anchor: string;
	sessionDates: readonly string[];
	calendarHash: string;
	windows: readonly TopixBackfillWindowInput[];
}

export interface TopixBackfillPreview extends TopixBackfillInput {
	previewId: string;
	windowCount: number;
	knownSessionCount: number;
	createdAt: number;
	expiresAt: number;
}

export interface TopixBackfillRun {
	runId: string;
	previewId: string;
	mode: MarketDailyScanMode;
	kind: Kind;
	anchor: string;
	calendarHash: string;
	status: 'paused' | 'running' | 'complete' | 'partial' | 'failed';
	cursor: number;
	windowCount: number;
	completeWindows: number;
	missingWindows: number;
	failedWindows: number;
	sessionCount: number;
	verifiedCount: number;
	missingCount: number;
	availableAt: number;
	waitReason: TopixBackfillReason | null;
	createdAt: number;
	startedAt: number | null;
	updatedAt: number;
	finishedAt: number | null;
	leaseExpiresAt: number | null;
}

export interface TopixBackfillWindow extends TopixBackfillWindowInput {
	ordinal: number;
	verifyOnly: boolean;
	status: 'pending' | 'imported' | 'complete' | 'missing' | 'failed';
	importId: string;
	receivedDates: string[];
	verifiedDates: string[];
	attempts: number;
	reason: TopixBackfillReason | null;
}

export interface TopixBackfillLease extends TopixBackfillWindow {
	runId: string;
	mode: MarketDailyScanMode;
	anchor: string;
	phase: 'import' | 'verify';
	leaseToken: string;
	leaseExpiresAt: number;
}

export class TopixBackfillError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'TopixBackfillError';
		this.status = status;
		this.code = code;
	}
}

type PreviewRow = Omit<TopixBackfillPreview, 'sessionDates' | 'windows'> & {
	datesJson: string;
	windowsJson: string;
};
type WindowRow = Omit<
	TopixBackfillWindow,
	'sessionDates' | 'receivedDates' | 'verifiedDates' | 'verifyOnly'
> & { datesJson: string; receivedJson: string; verifiedJson: string; verifyOnly: number };
type LeaseRow = WindowRow &
	Pick<TopixBackfillLease, 'runId' | 'mode' | 'anchor' | 'leaseToken' | 'leaseExpiresAt'>;

const previewFields = `preview_id AS previewId, mode, kind, anchor_session AS anchor, calendar_hash AS calendarHash,
	session_dates_json AS datesJson, windows_json AS windowsJson, window_count AS windowCount,
	known_session_count AS knownSessionCount, created_at AS createdAt, expires_at AS expiresAt`;
const windowFields = `w.ordinal, w.from_session AS "from", w.to_session AS "to", w.session_dates_json AS datesJson,
	w.verify_only AS verifyOnly, w.import_id AS importId, w.status, w.received_dates_json AS receivedJson,
	w.verified_dates_json AS verifiedJson, w.attempts, w.reason`;
const verified = `p.known_session_count + (SELECT COALESCE(SUM(json_array_length(w.verified_dates_json)), 0)
	FROM market_topix_backfill_windows w WHERE w.run_id = r.run_id)`;
const runSelect = `SELECT r.run_id AS runId, r.preview_id AS previewId, r.mode, p.kind, p.anchor_session AS anchor,
	p.calendar_hash AS calendarHash, r.status, r.cursor, r.window_count AS windowCount, r.available_at AS availableAt,
	r.wait_reason AS waitReason, r.created_at AS createdAt, r.started_at AS startedAt, r.updated_at AS updatedAt,
	r.finished_at AS finishedAt, r.lease_expires_at AS leaseExpiresAt, 301 AS sessionCount,
	(${verified}) AS verifiedCount, 301 - (${verified}) AS missingCount,
	(SELECT COUNT(*) FROM market_topix_backfill_windows w WHERE w.run_id = r.run_id AND status = 'complete') AS completeWindows,
	(SELECT COUNT(*) FROM market_topix_backfill_windows w WHERE w.run_id = r.run_id AND status = 'missing') AS missingWindows,
	(SELECT COUNT(*) FROM market_topix_backfill_windows w WHERE w.run_id = r.run_id AND status = 'failed') AS failedWindows
	FROM market_topix_backfill_runs r JOIN market_topix_backfill_previews p USING (preview_id)`;
const ownsRun = `r.run_id = ?1 AND r.lease_token = ?2 AND r.lease_expires_at > ?3
	AND r.status = 'running' AND r.cursor = ?4 AND r.mode = ?5`;
const joinWindow =
	'JOIN market_topix_backfill_windows w ON w.run_id = r.run_id AND w.ordinal = r.cursor';
const ownsWindow = `w.run_id = ?1 AND w.ordinal = ?4 AND w.import_id = ?6 AND w.status = ?7
	AND EXISTS (SELECT 1 FROM market_topix_backfill_runs r WHERE ${ownsRun})`;

function scope(lease: TopixBackfillLease, now: number) {
	return [
		lease.runId,
		lease.leaseToken,
		now,
		lease.ordinal,
		lease.mode,
		lease.importId,
		lease.phase === 'import' ? 'pending' : 'imported'
	] as const;
}

function validDates(dates: readonly unknown[]): dates is readonly string[] {
	return dates.every((date, index) => {
		const previous = dates[index - 1];
		return (
			typeof date === 'string' &&
			isProviderSession(date) &&
			(index === 0 || (typeof previous === 'string' && date > previous))
		);
	});
}

function validateId(id: string) {
	if (id.length !== 36 || !idPattern.test(id))
		throw new TopixBackfillError(400, 'invalid_id', 'Use a valid TOPIX backfill ID.');
}

function freeze(input: TopixBackfillInput) {
	const { mode, kind, anchor, calendarHash, sessionDates, windows } = input;
	if (
		!modes.includes(mode) ||
		!kinds.includes(kind) ||
		calendarHash.length !== 64 ||
		!hashPattern.test(calendarHash) ||
		sessionDates.length !== totalSessions ||
		!validDates(sessionDates) ||
		sessionDates.at(-1) !== anchor
	) {
		throw new TopixBackfillError(
			400,
			'invalid_plan',
			'Use exactly 301 confirmed JP sessions ending at the anchor.'
		);
	}
	const required = new Set(sessionDates);
	let scheduled = 0;
	const normalized = windows.map(({ from, to, sessionDates: dates, verifyOnly }, index) => {
		if (
			!isProviderSession(from) ||
			!isProviderSession(to) ||
			from > to ||
			from < sessionDates[0] ||
			to > anchor ||
			from.slice(0, 7) !== to.slice(0, 7) ||
			(index > 0 && from <= windows[index - 1].to) ||
			dates.length < 1 ||
			dates.length > 31 ||
			!validDates(dates) ||
			dates.some((date) => !required.has(date) || date < from || date > to) ||
			(verifyOnly !== undefined && typeof verifyOnly !== 'boolean')
		) {
			throw new TopixBackfillError(
				400,
				'invalid_windows',
				'Use disjoint month-bounded TOPIX windows with confirmed sessions.'
			);
		}
		scheduled += dates.length;
		return { from, to, sessionDates: dates, verifyOnly: verifyOnly === true };
	});
	return { normalized, knownSessionCount: totalSessions - scheduled };
}

function decodePreview({ datesJson, windowsJson, ...preview }: PreviewRow): TopixBackfillPreview {
	const output = {
		...preview,
		sessionDates: JSON.parse(datesJson) as string[],
		windows: JSON.parse(windowsJson) as TopixBackfillWindowInput[]
	};
	if (
		freeze(output).knownSessionCount !== output.knownSessionCount ||
		output.windows.length !== output.windowCount
	) {
		throw new Error('Invalid stored TOPIX backfill scope');
	}
	return output;
}

function decodeWindow({
	datesJson,
	receivedJson,
	verifiedJson,
	verifyOnly,
	...window
}: WindowRow): TopixBackfillWindow {
	return {
		...window,
		verifyOnly: Boolean(verifyOnly),
		sessionDates: JSON.parse(datesJson) as string[],
		receivedDates: JSON.parse(receivedJson) as string[],
		verifiedDates: JSON.parse(verifiedJson) as string[]
	};
}

export class MarketTopixBackfillStore {
	private readonly db: D1Database;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly maxAttempts: number;

	constructor(
		db: D1Database,
		{
			now = Date.now,
			leaseMs = 5 * 60_000,
			maxAttempts = 3
		}: {
			now?: () => number;
			leaseMs?: number;
			maxAttempts?: number;
		} = {}
	) {
		if (![leaseMs, maxAttempts].every((value) => Number.isSafeInteger(value) && value > 0))
			throw new Error('Invalid TOPIX backfill settings');
		this.db = db;
		this.now = now;
		this.leaseMs = leaseMs;
		this.maxAttempts = maxAttempts;
	}

	async preview(input: TopixBackfillInput): Promise<TopixBackfillPreview> {
		const { normalized, knownSessionCount } = freeze(input);
		const { mode, kind, anchor, calendarHash, sessionDates } = input;
		const now = this.now();
		if (anchor > new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)) {
			throw new TopixBackfillError(
				400,
				'invalid_plan',
				'The TOPIX anchor must be a confirmed session.'
			);
		}
		const previewId = crypto.randomUUID();
		const expiresAt = now + ttl;
		await this.db
			.prepare(
				`INSERT INTO market_topix_backfill_previews
			(preview_id, mode, kind, anchor_session, calendar_hash, session_dates_json, windows_json, window_count,
			known_session_count, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				previewId,
				mode,
				kind,
				anchor,
				calendarHash,
				JSON.stringify(sessionDates),
				JSON.stringify(normalized),
				normalized.length,
				knownSessionCount,
				now,
				expiresAt
			)
			.run();
		return {
			previewId,
			mode,
			kind,
			anchor,
			calendarHash,
			sessionDates: [...sessionDates],
			windows: normalized,
			windowCount: normalized.length,
			knownSessionCount,
			createdAt: now,
			expiresAt
		};
	}

	async getPreview(id: string): Promise<TopixBackfillPreview | null> {
		validateId(id);
		const row = await this.db
			.prepare(`SELECT ${previewFields} FROM market_topix_backfill_previews WHERE preview_id = ?`)
			.bind(id)
			.first<PreviewRow>();
		return row && decodePreview(row);
	}

	async commit(
		previewId: string,
		{ mode, start = false }: { mode?: MarketDailyScanMode; start?: boolean } = {}
	): Promise<TopixBackfillRun> {
		const preview = await this.getPreview(previewId);
		if (!preview)
			throw new TopixBackfillError(404, 'preview_not_found', 'TOPIX preview was not found.');
		if (mode !== undefined && mode !== preview.mode)
			throw new TopixBackfillError(409, 'preview_mode', 'TOPIX preview uses a different mode.');
		const now = this.now();
		const runId = crypto.randomUUID();
		const [, , saved] = await this.db.batch<TopixBackfillRun>([
			this.db
				.prepare(
					`INSERT INTO market_topix_backfill_runs
				(run_id, preview_id, mode, status, window_count, available_at, created_at, updated_at, started_at, finished_at)
				SELECT ?1, preview_id, mode, CASE WHEN window_count = 0 THEN 'complete' WHEN ?4 = 1 THEN 'running' ELSE 'paused' END,
				window_count, ?2, ?2, ?2, CASE WHEN ?4 = 1 AND window_count > 0 THEN ?2 END, CASE WHEN window_count = 0 THEN ?2 END
				FROM market_topix_backfill_previews WHERE preview_id = ?3 AND mode = ?5 AND expires_at > ?2
				ON CONFLICT DO NOTHING`
				)
				.bind(runId, now, previewId, Number(start), preview.mode),
			this.db
				.prepare(
					`INSERT INTO market_topix_backfill_windows
				(run_id, ordinal, from_session, to_session, session_dates_json, verify_only, import_id, status)
				SELECT r.run_id, e.key, json_extract(e.value,'$.from'), json_extract(e.value,'$.to'),
				json_extract(e.value,'$.sessionDates'), json_extract(e.value,'$.verifyOnly'),
				'topix-v1-' || r.run_id || '-' || e.key,
				CASE WHEN json_extract(e.value,'$.verifyOnly') THEN 'imported' ELSE 'pending' END
				FROM market_topix_backfill_runs r JOIN market_topix_backfill_previews p USING (preview_id)
				CROSS JOIN json_each(p.windows_json) e WHERE r.run_id = ?`
				)
				.bind(runId),
			this.db.prepare(`${runSelect} WHERE r.preview_id = ?`).bind(previewId)
		]);
		if (saved.results[0]) return saved.results[0];
		if (preview.expiresAt <= now)
			throw new TopixBackfillError(409, 'preview_expired', 'TOPIX preview expired.');
		throw new TopixBackfillError(
			409,
			'backfill_open',
			'A TOPIX backfill is already open in this mode.'
		);
	}

	get(runId: string): Promise<TopixBackfillRun | null> {
		validateId(runId);
		return this.db.prepare(`${runSelect} WHERE r.run_id = ?`).bind(runId).first<TopixBackfillRun>();
	}

	current(mode?: MarketDailyScanMode): Promise<TopixBackfillRun | null> {
		return this.db
			.prepare(
				`${runSelect} WHERE (?1 IS NULL OR r.mode = ?1)
			ORDER BY r.status IN ('paused','running') DESC, r.created_at DESC, r.rowid DESC LIMIT 1`
			)
			.bind(mode ?? null)
			.first<TopixBackfillRun>();
	}

	async listWindows(
		runId: string,
		{ offset = 0, limit = 50 }: { offset?: number; limit?: number } = {}
	): Promise<TopixBackfillWindow[]> {
		validateId(runId);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 100
		) {
			throw new TopixBackfillError(
				400,
				'invalid_page',
				'TOPIX backfill pages are limited to 100 windows.'
			);
		}
		const { results } = await this.db
			.prepare(
				`SELECT ${windowFields} FROM market_topix_backfill_windows w
			WHERE run_id = ? ORDER BY ordinal LIMIT ? OFFSET ?`
			)
			.bind(runId, limit, offset)
			.all<WindowRow>();
		return results.map(decodeWindow);
	}

	private async mutateRun(
		runId: string,
		update: D1PreparedStatement
	): Promise<TopixBackfillRun | null> {
		const [mutation, found] = await this.db.batch<TopixBackfillRun>([
			update,
			this.db.prepare(`${runSelect} WHERE r.run_id = ?`).bind(runId)
		]);
		return mutation.meta.changes ? (found.results[0] ?? null) : null;
	}

	pause(
		runId: string,
		{ leaseToken, reason }: { leaseToken?: string; reason?: TopixBackfillReason } = {}
	) {
		validateId(runId);
		if (reason !== undefined && !reasons.includes(reason)) throw new Error('Invalid TOPIX pause');
		return this.mutateRun(
			runId,
			this.db
				.prepare(
					`UPDATE market_topix_backfill_runs
			SET status = 'paused', updated_at = ?2, lease_token = NULL, lease_expires_at = NULL,
				wait_reason = COALESCE(?4, wait_reason)
			WHERE run_id = ?1 AND status = 'running' AND (?3 IS NULL OR (lease_token = ?3 AND lease_expires_at > ?2))`
				)
				.bind(runId, this.now(), leaseToken ?? null, reason ?? null)
		);
	}

	resume(runId: string, { started }: { started?: boolean } = {}) {
		validateId(runId);
		return this.mutateRun(
			runId,
			this.db
				.prepare(
					`UPDATE market_topix_backfill_runs
			SET status = 'running', updated_at = ?2, started_at = COALESCE(started_at, ?2), wait_reason = NULL
			WHERE run_id = ?1 AND status = 'paused' AND (?3 IS NULL OR (started_at IS NOT NULL) = ?3)`
				)
				.bind(runId, this.now(), started === undefined ? null : Number(started))
		);
	}

	async claim(runId: string): Promise<TopixBackfillLease | null> {
		validateId(runId);
		const now = this.now();
		const token = crypto.randomUUID();
		const [, result] = await this.db.batch<LeaseRow>([
			this.db
				.prepare(
					`UPDATE market_topix_backfill_runs
				SET lease_token = ?3, lease_expires_at = ?4, updated_at = ?2, wait_reason = NULL
				WHERE run_id = ?1 AND status = 'running' AND available_at <= ?2 AND cursor < window_count
				AND (lease_expires_at IS NULL OR lease_expires_at <= ?2)`
				)
				.bind(runId, now, token, now + this.leaseMs),
			this.db
				.prepare(
					`SELECT ${windowFields}, r.run_id AS runId, r.mode, p.anchor_session AS anchor,
				r.lease_token AS leaseToken, r.lease_expires_at AS leaseExpiresAt
				FROM market_topix_backfill_runs r ${joinWindow} JOIN market_topix_backfill_previews p USING (preview_id)
				WHERE r.run_id = ?1 AND r.lease_token = ?2`
				)
				.bind(runId, token)
		]);
		const row = result.results[0];
		if (!row) return null;
		const { runId: id, mode, anchor, leaseToken, leaseExpiresAt, ...window } = row;
		return {
			...decodeWindow(window),
			runId: id,
			mode,
			anchor,
			leaseToken,
			leaseExpiresAt,
			phase: window.status === 'pending' ? 'import' : 'verify'
		};
	}

	async isLeaseActive(lease: TopixBackfillLease): Promise<boolean> {
		const owned = await this.db
			.prepare(
				`SELECT 1 AS owned FROM market_topix_backfill_runs r ${joinWindow}
			WHERE ${ownsRun} AND w.import_id = ?6 AND w.status = ?7`
			)
			.bind(...scope(lease, this.now()))
			.first<number>('owned');
		return owned === 1;
	}

	private async advance(
		lease: TopixBackfillLease,
		now: number,
		availableAt: number,
		update: D1PreparedStatement
	) {
		const bindings = [lease.runId, lease.leaseToken, now, lease.ordinal, lease.mode, availableAt];
		const [mutation, , found] = await this.db.batch<TopixBackfillRun>([
			update,
			this.db
				.prepare(
					`WITH step AS MATERIALIZED (
				SELECT w.status IN ${terminal} AS terminal, w.reason FROM market_topix_backfill_windows w
				WHERE w.run_id = ?1 AND w.ordinal = ?4 AND w.last_action_token = ?2
			), coverage AS MATERIALIZED (
				SELECT (${verified}) AS verified_count FROM market_topix_backfill_runs r
				JOIN market_topix_backfill_previews p USING (preview_id) WHERE r.run_id = ?1
			)
			UPDATE market_topix_backfill_runs AS r SET lease_token = NULL, lease_expires_at = NULL, updated_at = ?3,
				cursor = CASE WHEN (SELECT terminal FROM step) THEN cursor + 1 ELSE cursor END,
				status = CASE WHEN (SELECT terminal FROM step) AND cursor + 1 = window_count THEN CASE
					WHEN (SELECT verified_count FROM coverage) = 301 THEN 'complete'
					WHEN (SELECT verified_count FROM coverage) = 0 AND EXISTS (
						SELECT 1 FROM market_topix_backfill_windows WHERE run_id = ?1 AND status = 'failed'
					) THEN 'failed' ELSE 'partial' END ELSE status END,
				finished_at = CASE WHEN (SELECT terminal FROM step) AND cursor + 1 = window_count THEN ?3 END,
				available_at = CASE WHEN (SELECT terminal FROM step) THEN ?3 ELSE max(?3, ?6) END,
				wait_reason = CASE WHEN NOT (SELECT terminal FROM step) THEN (SELECT reason FROM step) END
			WHERE ${ownsRun} AND EXISTS (SELECT 1 FROM step)`
				)
				.bind(...bindings),
			this.db.prepare(`${runSelect} WHERE r.run_id = ?`).bind(lease.runId)
		]);
		return mutation.meta.changes ? (found.results[0] ?? null) : null;
	}

	markImported(
		lease: TopixBackfillLease,
		{ fixtureDates = [] }: { fixtureDates?: readonly string[] } = {}
	) {
		if (lease.phase !== 'import') return Promise.resolve(null);
		if (
			fixtureDates.length > 31 ||
			!validDates(fixtureDates) ||
			(lease.mode === 'live' && fixtureDates.length)
		) {
			throw new TopixBackfillError(400, 'invalid_dates', 'Use valid fixture observation dates.');
		}
		const now = this.now();
		const nativeReceipt = `i.id = w.import_id AND i.instrument_id = 'jquants:TOPIX'
			AND i.from_session = w.from_session AND i.to_session = w.to_session`;
		const update = this.db
			.prepare(
				`UPDATE market_topix_backfill_windows AS w SET status = 'imported', attempts = 0,
			reason = NULL, last_action_token = ?2, received_dates_json = CASE WHEN ?5 = 'fixture' THEN ?8 ELSE (
				SELECT json_group_array(e.value) FROM json_each(w.session_dates_json) e WHERE EXISTS (
					SELECT 1 FROM market_import_jobs i JOIN market_bar_observations o USING (job_order)
					WHERE ${nativeReceipt} AND o.instrument_id = i.instrument_id AND o.session = e.value
				)
			) END WHERE ${ownsWindow} AND w.verify_only = 0
			AND ((?5 = 'fixture' AND NOT EXISTS (SELECT 1 FROM json_each(?8) e
				WHERE e.value NOT IN (SELECT value FROM json_each(w.session_dates_json)))) OR
				(?5 = 'live' AND EXISTS (SELECT 1 FROM market_import_jobs i WHERE ${nativeReceipt})))`
			)
			.bind(...scope(lease, now), JSON.stringify(fixtureDates));
		return this.advance(lease, now, now, update);
	}

	completeWindow(
		lease: TopixBackfillLease,
		{ verifiedDates }: { verifiedDates: readonly string[] }
	) {
		if (lease.phase !== 'verify') return Promise.resolve(null);
		if (verifiedDates.length > 31 || !validDates(verifiedDates)) {
			throw new TopixBackfillError(400, 'invalid_dates', 'Use valid verified TOPIX session dates.');
		}
		const now = this.now();
		const full = 'json_array_length(?8) = json_array_length(w.session_dates_json)';
		const update = this.db
			.prepare(
				`UPDATE market_topix_backfill_windows AS w SET verified_dates_json = ?8,
			status = CASE WHEN ${full} THEN 'complete' ELSE 'missing' END, last_action_token = ?2,
			reason = CASE WHEN ${full} THEN NULL WHEN json_array_length(w.received_dates_json) = 0 AND verify_only = 0
				AND json_array_length(?8) = 0 THEN 'no_rows' ELSE 'missing_sessions' END
			WHERE ${ownsWindow} AND NOT EXISTS (SELECT 1 FROM json_each(?8) e
				WHERE e.value NOT IN (SELECT value FROM json_each(w.session_dates_json)))`
			)
			.bind(...scope(lease, now), JSON.stringify(verifiedDates));
		return this.advance(lease, now, now, update);
	}

	defer(
		lease: TopixBackfillLease,
		{ reason, availableAt }: { reason: TopixBackfillReason; availableAt: number }
	) {
		const now = this.now();
		this.validateWait(reason, availableAt);
		return this.mutateRun(
			lease.runId,
			this.db
				.prepare(
					`UPDATE market_topix_backfill_runs AS r
			SET lease_token = NULL, lease_expires_at = NULL, available_at = max(?3, ?8), wait_reason = ?9, updated_at = ?3
			WHERE ${ownsRun} AND EXISTS (SELECT 1 FROM market_topix_backfill_windows w
				WHERE w.run_id = r.run_id AND w.ordinal = r.cursor AND w.import_id = ?6 AND w.status = ?7)`
				)
				.bind(...scope(lease, now), availableAt, reason)
		);
	}

	fail(
		lease: TopixBackfillLease,
		{
			reason,
			retryable = false,
			availableAt
		}: {
			reason: TopixBackfillReason;
			retryable?: boolean;
			availableAt?: number;
		}
	) {
		const now = this.now();
		const next = availableAt ?? now + 1_000;
		this.validateWait(reason, next);
		const update = this.db
			.prepare(
				`UPDATE market_topix_backfill_windows AS w SET attempts = attempts + 1,
			status = CASE WHEN ?9 = 1 AND attempts + 1 < ?10 THEN status ELSE 'failed' END,
			reason = ?8, last_action_token = ?2 WHERE ${ownsWindow}`
			)
			.bind(...scope(lease, now), reason, Number(retryable), this.maxAttempts);
		return this.advance(lease, now, next, update);
	}

	private validateWait(reason: TopixBackfillReason, at: number) {
		if (!reasons.includes(reason) || !Number.isSafeInteger(at) || at < 0)
			throw new Error('Invalid TOPIX wait');
	}
}
