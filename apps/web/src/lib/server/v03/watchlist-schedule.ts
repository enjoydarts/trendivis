import { isProviderSession } from '@trendivis/providers';
import type { AnalysisBucket } from './artifacts.ts';
import { PrivateAnalysisInputError } from './private-input.ts';
import {
	PrivateWatchlistPreparationStore,
	WatchlistPreparationError
} from './watchlist-preparation.ts';
import { WatchlistAnalysisWorkspace } from './watchlist-workspace.ts';
import { AnalysisRequestError } from './workspace.ts';

const jobFields = `scan_id AS id, session_date AS session, status, available_at AS availableAt,
	preparation_id AS preparationId, reason`;
const due = "status IN ('waiting', 'preparing') AND available_at <= ?";

export interface WatchlistScheduleJob {
	id: string;
	session: string;
	status: 'waiting' | 'preparing' | 'queued' | 'blocked';
	availableAt: number;
	preparationId: string | null;
	reason: string | null;
}

interface ScheduleOptions {
	now?: () => number;
	leaseMs?: number;
	retryBaseMs?: number;
	preparation?: PrivateWatchlistPreparationStore;
}

interface ClaimedJob extends WatchlistScheduleJob {
	attempts: number;
}

export class PrivateWatchlistSchedule {
	private readonly db: D1Database;
	private readonly workspace: WatchlistAnalysisWorkspace;
	private readonly preparation: PrivateWatchlistPreparationStore;
	private readonly now: () => number;
	private readonly leaseMs: number;
	private readonly retryBaseMs: number;

	constructor(db: D1Database, bucket: AnalysisBucket, options: ScheduleOptions = {}) {
		this.db = db;
		this.workspace = new WatchlistAnalysisWorkspace(db, bucket);
		this.now = options.now ?? Date.now;
		this.leaseMs = options.leaseMs ?? 120_000;
		this.retryBaseMs = options.retryBaseMs ?? 60_000;
		this.preparation =
			options.preparation ??
			new PrivateWatchlistPreparationStore(db, bucket, {
				now: this.now,
				leaseMs: this.leaseMs
			});
		if (
			![this.leaseMs, this.retryBaseMs].every((value) => Number.isSafeInteger(value) && value > 0)
		) {
			throw new Error('Invalid watchlist schedule intervals');
		}
	}

	async ensure(session: string): Promise<WatchlistScheduleJob | null> {
		if (!isProviderSession(session)) return null;
		const now = this.now();
		const [, job] = await this.db.batch<WatchlistScheduleJob>([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_schedule (scan_id, session_date, available_at)
				SELECT id, session_date, ?2 FROM market_jquants_completed_scans
				WHERE session_date = ?1 AND completed_at <= ?3
				ON CONFLICT (session_date) DO NOTHING`
				)
				.bind(session, now, new Date(now).toISOString()),
			this.db
				.prepare(`SELECT ${jobFields} FROM private_watchlist_schedule WHERE session_date = ?`)
				.bind(session)
		]);
		return job.results[0] ?? null;
	}

	latest(): Promise<WatchlistScheduleJob | null> {
		return this.db
			.prepare(
				`SELECT ${jobFields} FROM private_watchlist_schedule ORDER BY session_date DESC LIMIT 1`
			)
			.first();
	}

	private get(id: string): Promise<WatchlistScheduleJob | null> {
		return this.db
			.prepare(`SELECT ${jobFields} FROM private_watchlist_schedule WHERE scan_id = ?`)
			.bind(id)
			.first();
	}

	async listReady(limit = 20): Promise<WatchlistScheduleJob[]> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw new Error('Invalid watchlist schedule limit');
		const { results } = await this.db
			.prepare(
				`SELECT ${jobFields} FROM private_watchlist_schedule
			WHERE ${due} ORDER BY available_at, scan_id LIMIT ?`
			)
			.bind(this.now(), limit)
			.all<WatchlistScheduleJob>();
		return results;
	}

	async advance(id: string): Promise<WatchlistScheduleJob | null> {
		const now = this.now();
		const token = crypto.randomUUID();
		const job = await this.db
			.prepare(
				`UPDATE private_watchlist_schedule SET lease_token = ?, available_at = ?
			WHERE scan_id = ? AND ${due} RETURNING ${jobFields}, attempts`
			)
			.bind(token, now + this.leaseMs, id, now)
			.first<ClaimedJob>();
		if (!job) return this.get(id);
		try {
			const cutoff = new Date(this.now()).toISOString();
			const confirmed = await this.db
				.prepare(
					`SELECT 1 FROM market_jquants_completed_scans
				WHERE id = ? AND session_date = ? AND completed_at <= ?`
				)
				.bind(id, job.session, cutoff)
				.first();
			if (!confirmed) {
				await this.settle(id, token, 'blocked', 'scan_unavailable');
			} else if (job.status === 'waiting') {
				if (
					!(await this.preparation.freezeScheduled({ id, token, session: job.session }, cutoff))
				) {
					await this.settle(id, token, 'waiting', null);
				}
			} else if (job.preparationId) {
				await this.continuePreparation(job, token, job.preparationId);
			} else {
				throw new Error('Scheduled watchlist preparation is missing');
			}
		} catch (error) {
			if (
				(error instanceof WatchlistPreparationError && error.code === 'invalid_session') ||
				(error instanceof AnalysisRequestError &&
					(error.code === 'watchlist_no_eligible_inputs' || error.code === 'private_run_purged'))
			) {
				await this.settle(id, token, 'blocked', error.code);
			} else {
				const reason =
					error instanceof PrivateAnalysisInputError
						? (error.preparation?.state ?? error.code)
						: error instanceof WatchlistPreparationError
							? error.code
							: 'storage_unavailable';
				await this.defer(job, token, reason);
			}
		}
		return this.get(id);
	}

	private async continuePreparation(job: ClaimedJob, token: string, preparationId: string) {
		const preparation = await this.preparation.getProgress(preparationId);
		if (!preparation) throw new Error('Scheduled watchlist preparation is unavailable');
		if (preparation.status === 'ready') {
			await this.workspace.queue(preparationId);
			await this.settle(job.id, token, 'queued', null);
		} else if (preparation.status === 'blocked') {
			await this.settle(job.id, token, 'blocked', preparation.benchmarkExclusion);
		} else if (preparation.active) {
			await this.defer(job, token, null);
		} else {
			const advanced = await this.preparation.advanceProgress(preparationId);
			if (!advanced) throw new Error('Scheduled watchlist preparation is unavailable');
			if (advanced.active) await this.defer(job, token, null);
			else await this.settle(job.id, token, 'preparing', null);
		}
	}

	private defer(job: ClaimedJob, token: string, reason: string | null) {
		const delay = Math.min(this.retryBaseMs * 2 ** Math.min(job.attempts, 6), 30 * 60_000);
		return this.settle(job.id, token, job.status, reason, delay, job.attempts + 1);
	}

	private async settle(
		id: string,
		token: string,
		status: WatchlistScheduleJob['status'],
		reason: string | null,
		delay = 0,
		attempts = 0
	) {
		const now = this.now();
		await this.db
			.prepare(
				`UPDATE private_watchlist_schedule SET status = ?, reason = ?,
			available_at = ?, attempts = ?, lease_token = NULL
			WHERE scan_id = ? AND lease_token = ? AND available_at > ?`
			)
			.bind(status, reason, now + delay, attempts, id, token, now)
			.run();
	}
}
