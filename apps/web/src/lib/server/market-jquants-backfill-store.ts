import type { Session } from '@trendivis/contracts';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	isProviderSession,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import type {
	MarketDailyScanJob,
	MarketDailyScanMode,
	MarketDailyScanStatus
} from './market-daily-scans.ts';
import { scheduledScanDate } from './market-scan-schedule.ts';
import { sha256 } from './v03/artifacts.ts';

const maximumSessions = 1306;
const previewLifetime = 30 * 60_000;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const terminal = "('complete', 'partial', 'failed')";
const open = "('paused', 'running')";
const waitReasons = ['budget', 'daily_priority', 'scan_pending'] as const;
type WaitReason = (typeof waitReasons)[number];

export interface JQuantsBackfillCalendar {
	source: string;
	hash?: string;
	coverage: { from: string; to: string };
	sessions: readonly Pick<Session, 'date' | 'closesAt'>[];
}

type Calendar = (from: string, to: string) => JQuantsBackfillCalendar | null;

export interface JQuantsBackfillPreview {
	previewId: string;
	mode: MarketDailyScanMode;
	from: string;
	to: string;
	latestReadySession: string;
	sessionDates: string[];
	sessionCount: number;
	calendarSource: string;
	calendarHash: string;
	coverageFrom: string;
	coverageTo: string;
	createdAt: number;
	expiresAt: number;
	existingScanCount: number;
	existingCompleteCount: number;
}

export interface JQuantsBackfillRun {
	runId: string;
	previewId: string;
	mode: MarketDailyScanMode;
	from: string;
	to: string;
	status: 'paused' | 'running' | 'complete' | 'partial' | 'failed';
	cursor: number;
	sessionCount: number;
	completedCount: number;
	partialCount: number;
	failedCount: number;
	availableAt: number;
	waitReason: WaitReason | null;
	createdAt: number;
	startedAt: number | null;
	updatedAt: number;
	finishedAt: number | null;
	leaseExpiresAt: number | null;
}

export interface JQuantsBackfillDate {
	ordinal: number;
	sessionDate: string;
	scanId: string | null;
	status: 'pending' | MarketDailyScanStatus;
	backfillOwned: boolean;
	availableAt: number | null;
}

export interface JQuantsBackfillLease {
	runId: string;
	mode: MarketDailyScanMode;
	sessionDate: string;
	ordinal: number;
	scanId: string | null;
	leaseToken: string;
	leaseExpiresAt: number;
}

type PreviewRow = Omit<JQuantsBackfillPreview, 'sessionDates'> & { sessionDatesJson: string };
export class JQuantsBackfillError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'JQuantsBackfillError';
		this.status = status;
		this.code = code;
	}
}

const previewFields = `preview_id AS previewId, mode, from_session AS "from", to_session AS "to",
	latest_ready_session AS latestReadySession, session_dates_json AS sessionDatesJson,
	session_count AS sessionCount, calendar_source AS calendarSource, calendar_hash AS calendarHash,
	coverage_from AS coverageFrom, coverage_to AS coverageTo, created_at AS createdAt, expires_at AS expiresAt,
	existing_scan_count AS existingScanCount, existing_complete_count AS existingCompleteCount`;
const runFields = `r.run_id AS runId, r.preview_id AS previewId, r.mode, p.from_session AS "from", p.to_session AS "to",
	r.status, r.cursor, r.session_count AS sessionCount, r.available_at AS availableAt, r.wait_reason AS waitReason,
	r.created_at AS createdAt, r.started_at AS startedAt, r.updated_at AS updatedAt, r.finished_at AS finishedAt,
	r.lease_expires_at AS leaseExpiresAt,
	(SELECT COUNT(*) FROM market_jquants_backfill_dates d JOIN market_daily_scans j ON j.id = d.job_id
	 WHERE d.run_id = r.run_id AND j.status = 'complete') AS completedCount,
	(SELECT COUNT(*) FROM market_jquants_backfill_dates d JOIN market_daily_scans j ON j.id = d.job_id
	 WHERE d.run_id = r.run_id AND j.status = 'partial') AS partialCount,
	(SELECT COUNT(*) FROM market_jquants_backfill_dates d JOIN market_daily_scans j ON j.id = d.job_id
	 WHERE d.run_id = r.run_id AND j.status = 'failed') AS failedCount`;
const runSelect = `SELECT ${runFields} FROM market_jquants_backfill_runs r
	JOIN market_jquants_backfill_previews p USING (preview_id)`;
const canonicalScan =
	"j.mode = r.mode AND j.provider = 'jquants' AND j.exchange = 'JP' AND j.session_date = d.session_date";
const openRunLease =
	"r.run_id = ?1 AND r.status = 'running' AND r.lease_token = ?2 AND r.lease_expires_at > ?3";
const ownedDate = `${openRunLease} AND d.ordinal = ?4 AND d.session_date = ?5 AND r.mode = ?6`;
const cursorJoin =
	'JOIN market_jquants_backfill_dates d ON d.run_id = r.run_id AND d.ordinal = r.cursor';
const progress = `SELECT MIN(CASE WHEN COALESCE(j.status, 'pending') NOT IN ${terminal} THEN d.ordinal END) AS next_cursor,
	count(CASE WHEN j.status = 'complete' THEN 1 END) AS complete_count,
	count(CASE WHEN j.status = 'failed' THEN 1 END) AS failed_count
	FROM market_jquants_backfill_dates d LEFT JOIN market_daily_scans j ON j.id = d.job_id WHERE d.run_id = ?1`;
const terminalStatus = `CASE WHEN complete_count = r.session_count THEN 'complete'
	WHEN failed_count = r.session_count THEN 'failed' ELSE 'partial' END`;

function builtinCalendar(
	from: string,
	to: string,
	years?: ExchangeCalendarYears
): JQuantsBackfillCalendar | null {
	const sessions = exchangeSessions('JP', from, to, years);
	return sessions
		? { source: 'exchange_calendar_v1', coverage: exchangeCalendarCoverage('JP', years), sessions }
		: null;
}

function decodePreview({ sessionDatesJson, ...fields }: PreviewRow): JQuantsBackfillPreview {
	const sessionDates: unknown = JSON.parse(sessionDatesJson);
	if (
		!Array.isArray(sessionDates) ||
		sessionDates.length !== fields.sessionCount ||
		!sessionDates.every(
			(date: unknown, index): date is string =>
				typeof date === 'string' &&
				isProviderSession(date) &&
				date >= fields.from &&
				date <= fields.to &&
				(!index || date > sessionDates[index - 1])
		)
	) {
		throw new Error('Invalid stored J-Quants backfill calendar');
	}
	return { ...fields, sessionDates };
}

function validMode(mode: string): mode is MarketDailyScanMode {
	return mode === 'fixture' || mode === 'live';
}

function validateId(id: string) {
	if (id.length !== 36 || !idPattern.test(id))
		throw new JQuantsBackfillError(400, 'invalid_id', 'Use a valid backfill ID.');
}

function leaseScope(lease: JQuantsBackfillLease, now: number) {
	return [
		lease.runId,
		lease.leaseToken,
		now,
		lease.ordinal,
		lease.sessionDate,
		lease.mode
	] as const;
}

export class JQuantsBackfillStore {
	private readonly db: D1Database;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly calendar: Calendar;
	private readonly calendarYears?: ExchangeCalendarYears;

	constructor(
		db: D1Database,
		{
			now = Date.now,
			leaseMs = 5 * 60_000,
			calendar,
			calendarYears
		}: {
			now?: () => number;
			leaseMs?: number;
			calendar?: Calendar;
			calendarYears?: ExchangeCalendarYears;
		} = {}
	) {
		if (!Number.isSafeInteger(leaseMs) || leaseMs < 1)
			throw new Error('Invalid backfill lease duration');
		this.db = db;
		this.now = now;
		this.leaseMs = leaseMs;
		this.calendarYears = calendarYears;
		this.calendar = calendar ?? ((from, to) => builtinCalendar(from, to, calendarYears));
	}

	async preview({
		from,
		to,
		mode = 'live',
		latestReadySession
	}: {
		from: string;
		to: string;
		mode?: MarketDailyScanMode;
		latestReadySession?: string;
	}): Promise<JQuantsBackfillPreview> {
		if (
			!validMode(mode) ||
			!isProviderSession(from) ||
			!isProviderSession(to) ||
			from > to ||
			(latestReadySession !== undefined && !isProviderSession(latestReadySession))
		) {
			throw new JQuantsBackfillError(400, 'invalid_range', 'Use a valid backfill range.');
		}
		const earliest = new Date(to);
		earliest.setUTCFullYear(earliest.getUTCFullYear() - 5);
		if (Date.parse(from) < earliest.getTime())
			throw new JQuantsBackfillError(
				400,
				'invalid_range',
				'Backfill ranges are limited to five years.'
			);
		const now = this.now();
		const daily = scheduledScanDate('JP', now, this.calendarYears);
		const boundary =
			daily && latestReadySession && latestReadySession < daily ? latestReadySession : daily;
		if (!boundary || to >= boundary) {
			throw new JQuantsBackfillError(
				422,
				'daily_boundary',
				'End the range before the latest provider-ready daily session.'
			);
		}
		const calendar = this.calendar(from, to);
		if (
			!calendar ||
			!isProviderSession(calendar.coverage.from) ||
			!isProviderSession(calendar.coverage.to) ||
			calendar.coverage.from > from ||
			calendar.coverage.to < to ||
			!/^[a-zA-Z0-9_.-]{1,80}$/.test(calendar.source) ||
			(calendar.hash !== undefined && !digestPattern.test(calendar.hash))
		) {
			throw new JQuantsBackfillError(
				422,
				'calendar_coverage',
				'A confirmed JP calendar must cover the entire range.'
			);
		}
		const { sessions, coverage, source } = calendar;
		if (
			sessions.length > maximumSessions ||
			sessions.some(({ date, closesAt }, index) => {
				const close = Date.parse(closesAt);
				return (
					!isProviderSession(date) ||
					date < from ||
					date > to ||
					(index > 0 && date <= sessions[index - 1].date) ||
					!Number.isFinite(close) ||
					close > now ||
					new Date(close + 9 * 3_600_000).toISOString().slice(0, 10) !== date
				);
			})
		)
			throw new JQuantsBackfillError(
				422,
				'calendar_coverage',
				'The confirmed session list is invalid.'
			);
		if (!sessions.length)
			throw new JQuantsBackfillError(
				422,
				'no_sessions',
				'The range contains no confirmed JP sessions.'
			);
		const digest = await sha256(
			new TextEncoder().encode(
				JSON.stringify([
					source,
					calendar.hash ?? null,
					coverage.from,
					coverage.to,
					sessions.map(({ date, closesAt }) => [date, closesAt])
				])
			)
		);
		const dates = sessions.map(({ date }) => date);
		const row = await this.db
			.prepare(
				`INSERT INTO market_jquants_backfill_previews
			(preview_id, mode, from_session, to_session, latest_ready_session, session_dates_json, session_count,
			calendar_source, calendar_hash, coverage_from, coverage_to, created_at, expires_at, existing_scan_count, existing_complete_count)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, count(j.id), count(CASE WHEN j.status = 'complete' THEN 1 END)
			FROM json_each(?6) e LEFT JOIN market_daily_scans j
			ON j.mode = ?2 AND j.provider = 'jquants' AND j.exchange = 'JP' AND j.session_date = e.value
			RETURNING ${previewFields}`
			)
			.bind(
				crypto.randomUUID(),
				mode,
				from,
				to,
				boundary,
				JSON.stringify(dates),
				dates.length,
				source,
				digest,
				coverage.from,
				coverage.to,
				now,
				now + previewLifetime
			)
			.first<PreviewRow>();
		if (!row) throw new Error('JP backfill preview was not saved');
		return decodePreview(row);
	}

	async getPreview(previewId: string): Promise<JQuantsBackfillPreview | null> {
		validateId(previewId);
		const row = await this.db
			.prepare(`SELECT ${previewFields} FROM market_jquants_backfill_previews WHERE preview_id = ?`)
			.bind(previewId)
			.first<PreviewRow>();
		return row && decodePreview(row);
	}

	async commit(previewId: string, expectedMode?: MarketDailyScanMode): Promise<JQuantsBackfillRun> {
		const preview = await this.getPreview(previewId);
		if (!preview)
			throw new JQuantsBackfillError(
				404,
				'preview_not_found',
				'JP backfill preview was not found.'
			);
		if (expectedMode !== undefined && expectedMode !== preview.mode) {
			throw new JQuantsBackfillError(
				409,
				'preview_mode',
				'The backfill preview belongs to a different execution mode.'
			);
		}
		const id = crypto.randomUUID();
		const now = this.now();
		const [, , saved] = await this.db.batch<JQuantsBackfillRun>([
			this.db
				.prepare(
					`INSERT INTO market_jquants_backfill_runs
				(run_id, preview_id, mode, status, session_count, available_at, created_at, updated_at)
				SELECT ?1, preview_id, mode, 'paused', session_count, ?2, ?2, ?2
				FROM market_jquants_backfill_previews WHERE preview_id = ?3 AND expires_at > ?2
				AND mode = ?4 ON CONFLICT DO NOTHING`
				)
				.bind(id, now, previewId, preview.mode),
			this.db
				.prepare(
					`INSERT INTO market_jquants_backfill_dates (run_id, ordinal, session_date, job_id)
				SELECT r.run_id, e.key, e.value, j.id FROM market_jquants_backfill_runs r
				JOIN market_jquants_backfill_previews p USING (preview_id) CROSS JOIN json_each(p.session_dates_json) e
				LEFT JOIN market_daily_scans j ON j.mode = r.mode AND j.provider = 'jquants'
				AND j.exchange = 'JP' AND j.session_date = e.value WHERE r.run_id = ?`
				)
				.bind(id),
			this.db.prepare(`${runSelect} WHERE r.preview_id = ?`).bind(previewId)
		]);
		if (saved.results[0]) return saved.results[0];
		if (preview.expiresAt <= now)
			throw new JQuantsBackfillError(409, 'preview_expired', 'JP backfill preview expired.');
		throw new JQuantsBackfillError(
			409,
			'backfill_open',
			'Another JP backfill is already open in this mode.'
		);
	}

	get(runId: string): Promise<JQuantsBackfillRun | null> {
		validateId(runId);
		return this.db
			.prepare(`${runSelect} WHERE r.run_id = ?`)
			.bind(runId)
			.first<JQuantsBackfillRun>();
	}

	// The market header only needs the cursor, not the three per-date status totals.
	currentProgress(mode: MarketDailyScanMode) {
		return this.db
			.prepare(
				`SELECT r.status,r.cursor,r.session_count AS sessionCount,p.from_session AS "from",p.to_session AS "to"
			FROM market_jquants_backfill_runs r JOIN market_jquants_backfill_previews p USING (preview_id)
			WHERE r.mode=? ORDER BY r.status IN ${open} DESC,r.created_at DESC,r.rowid DESC LIMIT 1`
			)
			.bind(mode)
			.first<Pick<JQuantsBackfillRun, 'status' | 'cursor' | 'sessionCount' | 'from' | 'to'>>();
	}

	current(mode?: MarketDailyScanMode): Promise<JQuantsBackfillRun | null> {
		return this.db
			.prepare(
				`${runSelect} WHERE (? IS NULL OR r.mode = ?)
			ORDER BY r.status IN ${open} DESC, r.created_at DESC, r.rowid DESC LIMIT 1`
			)
			.bind(mode ?? null, mode ?? null)
			.first<JQuantsBackfillRun>();
	}

	async listDates(
		runId: string,
		{ offset = 0, limit = 50 }: { offset?: number; limit?: number } = {}
	): Promise<JQuantsBackfillDate[]> {
		validateId(runId);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 100
		) {
			throw new JQuantsBackfillError(
				400,
				'invalid_page',
				'Backfill date pages are limited to 100 sessions.'
			);
		}
		const rows = await this.db
			.prepare(
				`SELECT d.ordinal, d.session_date AS sessionDate, d.job_id AS scanId,
			COALESCE(j.status, 'pending') AS status, j.available_at AS availableAt, origin.job_id IS NOT NULL AS backfillOwned
			FROM market_jquants_backfill_dates d LEFT JOIN market_daily_scans j ON j.id = d.job_id
			LEFT JOIN market_jquants_backfill_jobs origin ON origin.job_id = d.job_id
			WHERE d.run_id = ? ORDER BY d.ordinal LIMIT ? OFFSET ?`
			)
			.bind(runId, limit, offset)
			.all<Omit<JQuantsBackfillDate, 'backfillOwned'> & { backfillOwned: number }>();
		return rows.results.map(({ backfillOwned, ...row }) => ({
			...row,
			backfillOwned: Boolean(backfillOwned)
		}));
	}

	private async transition(
		runId: string,
		update: D1PreparedStatement
	): Promise<JQuantsBackfillRun | null> {
		validateId(runId);
		const [updated, result] = await this.db.batch<JQuantsBackfillRun>([
			update,
			this.db.prepare(`${runSelect} WHERE r.run_id = ?`).bind(runId)
		]);
		return updated.meta.changes ? (result.results[0] ?? null) : null;
	}

	pause(
		runId: string,
		{ leaseToken }: { leaseToken?: string } = {}
	): Promise<JQuantsBackfillRun | null> {
		const update = this.db
			.prepare(
				`UPDATE market_jquants_backfill_runs
			SET status = 'paused', updated_at = ?2, lease_token = NULL, lease_expires_at = NULL
			WHERE run_id = ?1 AND status = 'running'
				AND (?3 IS NULL OR (lease_token = ?3 AND lease_expires_at > ?2))`
			)
			.bind(runId, this.now(), leaseToken ?? null);
		return this.transition(runId, update);
	}

	resume(
		runId: string,
		{ started }: { started?: boolean } = {}
	): Promise<JQuantsBackfillRun | null> {
		const update = this.db
			.prepare(
				`UPDATE market_jquants_backfill_runs
			SET status = 'running', updated_at = ?2, started_at = COALESCE(started_at, ?2)
			WHERE run_id = ?1 AND status = 'paused' AND (?3 IS NULL OR (started_at IS NOT NULL) = ?3)`
			)
			.bind(runId, this.now(), started === undefined ? null : Number(started));
		return this.transition(runId, update);
	}

	async isLeaseActive(lease: JQuantsBackfillLease): Promise<boolean> {
		const result = await this.db
			.prepare(
				`SELECT 1 AS owned FROM market_jquants_backfill_runs r ${cursorJoin} WHERE ${ownedDate}`
			)
			.bind(...leaseScope(lease, this.now()))
			.first<number>('owned');
		return result === 1;
	}

	async claim(runId: string): Promise<JQuantsBackfillLease | null> {
		validateId(runId);
		const now = this.now();
		const token = crypto.randomUUID();
		const expiresAt = now + this.leaseMs;
		const ready =
			"r.run_id = ?1 AND r.status = 'running' AND r.available_at <= ?2 AND (r.lease_expires_at IS NULL OR r.lease_expires_at <= ?2)";
		const [, , result] = await this.db.batch<JQuantsBackfillLease>([
			// Already-attached terminal jobs are accounted for without consuming worker ticks or provider calls.
			this.db
				.prepare(
					`WITH summary AS MATERIALIZED (${progress})
				UPDATE market_jquants_backfill_runs AS r SET
				cursor = COALESCE((SELECT next_cursor FROM summary), session_count),
				status = CASE WHEN (SELECT next_cursor FROM summary) IS NULL THEN (SELECT ${terminalStatus} FROM summary) ELSE status END,
				finished_at = CASE WHEN (SELECT next_cursor FROM summary) IS NULL THEN ?2 ELSE NULL END,
				lease_token = NULL, lease_expires_at = NULL, wait_reason = NULL, updated_at = ?2
				WHERE ${ready}`
				)
				.bind(runId, now),
			this.db
				.prepare(
					`UPDATE market_jquants_backfill_runs AS r SET lease_token = ?3, lease_expires_at = ?4, updated_at = ?2
				WHERE ${ready} AND r.cursor < r.session_count`
				)
				.bind(runId, now, token, expiresAt),
			this.db
				.prepare(
					`SELECT r.run_id AS runId, r.mode, d.session_date AS sessionDate,
				d.ordinal, d.job_id AS scanId, r.lease_token AS leaseToken, r.lease_expires_at AS leaseExpiresAt
				FROM market_jquants_backfill_runs r ${cursorJoin} WHERE ${openRunLease}`
				)
				.bind(runId, token, now)
		]);
		return result.results[0] ?? null;
	}

	async ensureScan(
		lease: JQuantsBackfillLease
	): Promise<{ job: MarketDailyScanJob; backfillOwned: boolean } | null> {
		const candidate = crypto.randomUUID();
		const scope = leaseScope(lease, this.now());
		const fromDate = `FROM market_jquants_backfill_runs r ${cursorJoin} WHERE ${ownedDate}`;
		const [, , , , found] = await this.db.batch<MarketDailyScanJob & { backfillOwned: number }>([
			this.db
				.prepare(
					`INSERT INTO market_daily_scans (id, mode, provider, exchange, session_date, status, available_at)
				SELECT ?7, r.mode, 'jquants', 'JP', d.session_date, 'queued', ?3 ${fromDate}
				ON CONFLICT (mode, provider, exchange, session_date) DO NOTHING`
				)
				.bind(...scope, candidate),
			this.db
				.prepare(
					`INSERT INTO market_daily_scan_symbols (job_id, symbol)
				SELECT j.id, e.value FROM market_daily_scans j CROSS JOIN json_each('["@master","@prices"]') e WHERE j.id = ?`
				)
				.bind(candidate),
			this.db
				.prepare(
					`INSERT INTO market_jquants_backfill_jobs (job_id, run_id, session_date)
				SELECT j.id, ?2, j.session_date FROM market_daily_scans j WHERE j.id = ?1`
				)
				.bind(candidate, lease.runId),
			this.db
				.prepare(
					`UPDATE market_jquants_backfill_dates SET job_id = (
				SELECT j.id FROM market_jquants_backfill_runs r ${cursorJoin} JOIN market_daily_scans j ON ${canonicalScan} WHERE ${ownedDate}
				) WHERE run_id = ?1 AND ordinal = ?4 AND EXISTS (SELECT 1 ${fromDate})`
				)
				.bind(...scope),
			this.db
				.prepare(
					`SELECT j.id, j.mode, j.provider, j.exchange, j.session_date AS sessionDate, j.status,
				j.available_at AS availableAt, EXISTS (SELECT 1 FROM market_jquants_backfill_jobs origin WHERE origin.job_id = j.id) AS backfillOwned
				FROM market_jquants_backfill_runs r ${cursorJoin} JOIN market_daily_scans j ON j.id = d.job_id AND ${canonicalScan}
				WHERE ${ownedDate}`
				)
				.bind(...scope)
		]);
		const row = found.results[0];
		if (!row) return null;
		const { backfillOwned, ...job } = row;
		return { job, backfillOwned: Boolean(backfillOwned) };
	}

	async settle(
		lease: JQuantsBackfillLease,
		{ availableAt, reason }: { availableAt?: number; reason?: WaitReason } = {}
	): Promise<JQuantsBackfillRun | null> {
		const now = this.now();
		const nextAt = availableAt ?? now;
		if (
			!Number.isSafeInteger(nextAt) ||
			nextAt < 0 ||
			(reason !== undefined && !waitReasons.includes(reason))
		) {
			throw new Error('Invalid backfill deferral');
		}
		const [released, saved] = await this.db.batch<JQuantsBackfillRun>([
			this.db
				.prepare(
					`WITH summary AS MATERIALIZED (${progress}), work AS MATERIALIZED (
				SELECT COALESCE(j.status, 'pending') IN ${terminal} AS terminal, j.available_at AS scan_available
				FROM market_jquants_backfill_runs r ${cursorJoin} LEFT JOIN market_daily_scans j ON j.id = d.job_id
				WHERE ${ownedDate}
			)
			UPDATE market_jquants_backfill_runs AS r SET lease_token = NULL, lease_expires_at = NULL, updated_at = ?3,
				cursor = CASE WHEN (SELECT terminal FROM work) THEN COALESCE((SELECT next_cursor FROM summary), session_count) ELSE cursor END,
				status = CASE WHEN (SELECT terminal FROM work) AND (SELECT next_cursor FROM summary) IS NULL
					THEN (SELECT ${terminalStatus} FROM summary) ELSE status END,
				finished_at = CASE WHEN (SELECT terminal FROM work) AND (SELECT next_cursor FROM summary) IS NULL THEN ?3 ELSE NULL END,
				available_at = CASE WHEN (SELECT terminal FROM work) THEN ?3 ELSE MAX(?3 + 1000, ?7, COALESCE((SELECT scan_available FROM work), 0)) END,
				wait_reason = CASE WHEN (SELECT terminal FROM work) THEN NULL ELSE ?8 END
			WHERE r.run_id = ?1 AND EXISTS (SELECT 1 FROM work)`
				)
				.bind(
					lease.runId,
					lease.leaseToken,
					now,
					lease.ordinal,
					lease.sessionDate,
					lease.mode,
					nextAt,
					reason ?? 'scan_pending'
				),
			this.db.prepare(`${runSelect} WHERE r.run_id = ?`).bind(lease.runId)
		]);
		return released.meta.changes ? (saved.results[0] ?? null) : null;
	}
}
