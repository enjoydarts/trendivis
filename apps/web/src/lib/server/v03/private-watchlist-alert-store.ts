import type { SignalEvent } from '@trendivis/contracts';
import { V03_NOTIFICATION_COOLDOWN_SESSIONS, V03_STRATEGIES } from '@trendivis/core';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { scheduledScanDate } from '../market-scan-schedule.ts';
import {
	AnalysisBatchStore,
	AnalysisSnapshotIntegrityError,
	type AnalysisSnapshotBucket
} from './batch.ts';
import type { WatchlistAnalysisPublication } from './watchlist-workspace.ts';
import { AnalysisRequestError } from './workspace.ts';

const dayMs = 86_400_000;
const pageSize = 25;
const groups = ['trend', 'momentum', 'volume', 'structure', 'relative'] as const;
const strategies = new Set<string>(V03_STRATEGIES);
const databaseNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
export const PRIVATE_ALERT_FRESHNESS_MS = dayMs;
export const PRIVATE_ALERT_DESTINATION = 'discord_mock' as const;
export const PRIVATE_ALERT_DAILY_LIMIT_MAX = 50;

type Status = 'pending' | 'suppressed' | 'leased' | 'delivered' | 'failed';
type AdmissionReason =
	| 'stale'
	| 'not_ranked'
	| 'not_strong'
	| 'conflict'
	| 'cooldown'
	| 'daily_limit'
	| 'calendar_unavailable'
	| 'publication_unavailable';
type Reason = AdmissionReason | 'disabled' | 'delivery_retry' | 'delivery_failed' | 'lease_expired';

export interface PrivateWatchlistAlertPayload {
	runKey: string;
	session: string;
	instrumentId: string;
	symbol: string;
	market: 'JP';
	strategyId: string;
	direction: SignalEvent['direction'];
	score: number;
	rank: number;
	grade: 'S' | 'A';
	firstPublishedAt: string;
	asOf: string;
	coverage: { included: number; requested: number };
	evidence: { group: (typeof groups)[number]; points: number }[];
}

export interface PrivateWatchlistAlert {
	id: number;
	eventId: string;
	destination: typeof PRIVATE_ALERT_DESTINATION;
	firstRunKey: string;
	firstPublishedAt: string;
	instrumentId: string;
	strategyId: string;
	direction: SignalEvent['direction'];
	admitted: boolean;
	status: Status;
	reason: Reason | null;
	payload: PrivateWatchlistAlertPayload | null;
	createdAt: string;
	availableAt: string;
	attempts: number;
	deliveredAt: string | null;
}

interface PolicyRow {
	enabled: 0 | 1;
	activated_at: string | null;
	revision: number;
	daily_limit: number;
}

interface Head {
	event_id: string;
	instrument_id: string;
	first_run_key: string;
	first_published_at: string;
	first_input_manifest_hash: string;
	first_session_date: string;
	event_json: string;
	tick: string;
	current_run: 0 | 1;
	revision: number;
}

interface OutboxRow {
	id: number;
	event_id: string;
	destination: typeof PRIVATE_ALERT_DESTINATION;
	first_run_key: string;
	first_published_at: string;
	instrument_id: string;
	strategy_id: string;
	direction: SignalEvent['direction'];
	admitted: 0 | 1;
	status: Status;
	reason: Reason | null;
	payload_json: string | null;
	created_at: string;
	available_at: string;
	attempts: number;
	delivered_at: string | null;
}

type Decision =
	| { reason: AdmissionReason; payload: null; cooldownUntil: null }
	| { reason: null; payload: PrivateWatchlistAlertPayload; cooldownUntil: string };

const firstUnprocessed = `SELECT signal.*, policy.revision, policy.daily_limit, clock.tick,
	strftime('%Y-%m-%d', clock.tick, '+9 hours') AS admission_day, EXISTS (
		SELECT 1 FROM analysis_publications AS pointer JOIN analysis_runs AS run
			ON run.sequence = pointer.run_sequence
		WHERE pointer.source = 'private' AND pointer.scope = 'watchlist' AND pointer.market = 'JP'
			AND run.run_key = signal.first_run_key AND run.status = 'complete'
			AND run.published_at = signal.first_published_at
	) AS current_run
	FROM private_watchlist_signals AS signal JOIN private_watchlist_alert_policy AS policy ON policy.id = 1
	CROSS JOIN clock
	WHERE policy.enabled = 1 AND signal.first_published_at > policy.activated_at
		AND signal.first_published_at <= clock.tick
		AND NOT EXISTS (SELECT 1 FROM private_watchlist_alerts
			WHERE event_id = signal.event_id AND destination = '${PRIVATE_ALERT_DESTINATION}')
	ORDER BY signal.first_published_at, signal.event_id LIMIT 1`;

function outboxView(row: OutboxRow): PrivateWatchlistAlert {
	return {
		id: row.id,
		eventId: row.event_id,
		destination: row.destination,
		firstRunKey: row.first_run_key,
		firstPublishedAt: row.first_published_at,
		instrumentId: row.instrument_id,
		strategyId: row.strategy_id,
		direction: row.direction,
		admitted: Boolean(row.admitted),
		status: row.status,
		reason: row.reason,
		payload: row.payload_json
			? (JSON.parse(row.payload_json) as PrivateWatchlistAlertPayload)
			: null,
		createdAt: row.created_at,
		availableAt: row.available_at,
		attempts: row.attempts,
		deliveredAt: row.delivered_at
	};
}

export function privateAlertJapanDate(at: number): string {
	return new Date(at + (9 * dayMs) / 24).toISOString().slice(0, 10);
}

function cooldownDate(publishedAt: number): string | null {
	const date = privateAlertJapanDate(publishedAt);
	const { to } = exchangeCalendarCoverage('JP');
	const end = privateAlertJapanDate(publishedAt + 21 * dayMs);
	return (
		exchangeSessions('JP', date, end < to ? end : to)?.filter((day) => day.date > date)[
			V03_NOTIFICATION_COOLDOWN_SESSIONS - 1
		]?.date ?? null
	);
}

function suppress(reason: AdmissionReason): Decision {
	return { reason, payload: null, cooldownUntil: null };
}

export class PrivateWatchlistAlertStore {
	private readonly db: D1Database;
	private readonly batch: AnalysisBatchStore<WatchlistAnalysisPublication>;
	private readonly now: () => number;
	private readonly databaseClock: boolean;

	constructor(
		db: D1Database,
		bucket: AnalysisSnapshotBucket,
		options: { now?: () => number } = {}
	) {
		this.db = db;
		this.batch = new AnalysisBatchStore(db, bucket, { source: 'private', scope: 'watchlist' });
		this.now = options.now ?? Date.now;
		this.databaseClock = options.now === undefined || options.now === Date.now;
	}

	async policy() {
		const policy = await this.db
			.prepare(
				'SELECT enabled, activated_at, revision, daily_limit FROM private_watchlist_alert_policy WHERE id = 1'
			)
			.first<PolicyRow>();
		if (!policy) throw new Error('Private watchlist alert policy is unavailable');
		return {
			enabled: Boolean(policy.enabled),
			activatedAt: policy.activated_at,
			revision: policy.revision,
			dailyLimit: policy.daily_limit
		};
	}

	async setEnabled(enabled: boolean, dailyLimit?: number): Promise<void> {
		if (
			dailyLimit !== undefined &&
			(!Number.isSafeInteger(dailyLimit) ||
				dailyLimit < 1 ||
				dailyLimit > PRIVATE_ALERT_DAILY_LIMIT_MAX)
		) {
			throw new AnalysisRequestError(400, 'alert_settings', 'Invalid daily alert limit');
		}
		const activation = this.databaseClock ? `max(?2, ${databaseNow})` : '?2';
		const statements = [
			this.db
				.prepare(
					`UPDATE private_watchlist_alert_policy
				SET enabled = ?1, activated_at = CASE WHEN enabled = 0 AND ?1 = 1 THEN ${activation} ELSE activated_at END,
					revision = revision + 1, daily_limit = coalesce(?3, daily_limit)
				WHERE id = 1`
				)
				.bind(Number(enabled), new Date(this.now()).toISOString(), dailyLimit ?? null)
		];
		if (!enabled) {
			statements.push(
				this.db
					.prepare(`UPDATE private_watchlist_alerts SET status = 'suppressed', reason = 'disabled',
					lease_token = NULL, lease_expires_at = NULL WHERE status IN ('pending', 'leased')`)
			);
		}
		const [updated] = await this.db.batch(statements);
		if (updated.meta.changes !== 1)
			throw new Error('Private watchlist alert policy is unavailable');
	}

	async list(
		beforeId?: number
	): Promise<{ items: PrivateWatchlistAlert[]; nextBeforeId: number | null }> {
		if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId < 1)) {
			throw new AnalysisRequestError(400, 'invalid_alert_cursor', 'Invalid alert journal cursor');
		}
		const { results } = await this.db
			.prepare(
				`SELECT id, event_id, destination, first_run_key, first_published_at,
			instrument_id, strategy_id, direction, admitted, status, reason, payload_json, created_at,
			available_at, attempts, delivered_at
			FROM private_watchlist_alerts WHERE ?1 IS NULL OR id < ?1 ORDER BY id DESC LIMIT ?2`
			)
			.bind(beforeId ?? null, pageSize + 1)
			.all<OutboxRow>();
		const items = results.slice(0, pageSize).map(outboxView);
		return { items, nextBeforeId: results.length > pageSize ? (items.at(-1)?.id ?? null) : null };
	}

	async admitNext(): Promise<boolean> {
		const clock = `clock AS (SELECT ${this.databaseClock ? `max(?1, ${databaseNow})` : '?1'} AS tick)`;
		const head = await this.db
			.prepare(`WITH ${clock} ${firstUnprocessed}`)
			.bind(new Date(this.now()).toISOString())
			.first<Head>();
		if (!head) return false;
		const event = JSON.parse(head.event_json) as SignalEvent;
		const timing = Date.parse(head.first_published_at);
		const { payload, reason, cooldownUntil } = await this.decide(head, event, timing);
		// The same earliest signal, active policy revision and publication pointer must still apply.
		const row = await this.db
			.prepare(
				`WITH ${clock}, head AS (${firstUnprocessed}), decision AS (
				SELECT head.*, CASE
					WHEN head.first_published_at <= strftime('%Y-%m-%dT%H:%M:%fZ', head.tick, '-24 hours') THEN 'stale'
					WHEN ?8 IS NOT NULL THEN ?8
					WHEN EXISTS (SELECT 1 FROM private_watchlist_alerts AS previous
						WHERE previous.destination = '${PRIVATE_ALERT_DESTINATION}' AND previous.admitted = 1
							AND previous.instrument_id = head.instrument_id AND previous.strategy_id = ?5
							AND previous.direction = ?6 AND previous.cooldown_until_date > ?7) THEN 'cooldown'
					WHEN (SELECT COUNT(*) FROM private_watchlist_alerts
						WHERE destination = '${PRIVATE_ALERT_DESTINATION}' AND admission_day = head.admission_day AND admitted = 1)
							>= head.daily_limit THEN 'daily_limit'
				END AS final_reason FROM head WHERE event_id = ?2 AND revision = ?3 AND current_run = ?4
			)
			INSERT INTO private_watchlist_alerts (
				event_id, destination, first_run_key, first_published_at, instrument_id, strategy_id, direction,
				admission_day, admitted, cooldown_until_date, status, reason, payload_json, created_at, available_at
			)
			SELECT event_id, '${PRIVATE_ALERT_DESTINATION}', first_run_key, first_published_at, instrument_id, ?5, ?6,
				admission_day, final_reason IS NULL, CASE WHEN final_reason IS NULL THEN ?9 END,
				CASE WHEN final_reason IS NULL THEN 'pending' ELSE 'suppressed' END, final_reason,
				CASE WHEN final_reason IS NULL THEN ?10 END, tick, tick FROM decision WHERE true
			ON CONFLICT (event_id, destination) DO NOTHING RETURNING id`
			)
			.bind(
				new Date(this.now()).toISOString(),
				head.event_id,
				head.revision,
				head.current_run,
				event.strategy_id,
				event.direction,
				privateAlertJapanDate(timing),
				reason,
				cooldownUntil,
				payload ? JSON.stringify(payload) : null
			)
			.first<number>('id');
		return row !== null;
	}

	private async decide(head: Head, event: SignalEvent, publishedAt: number): Promise<Decision> {
		if (!head.current_run || Date.parse(head.tick) - publishedAt >= PRIVATE_ALERT_FRESHNESS_MS)
			return suppress('stale');
		const readySession = scheduledScanDate('JP', publishedAt);
		const cooldownUntil = cooldownDate(publishedAt);
		if (!readySession || !cooldownUntil) return suppress('calendar_unavailable');
		if (readySession !== head.first_session_date) return suppress('stale');
		const snapshot = await this.batch.getResult(head.first_run_key).catch((cause: unknown) => {
			if (cause instanceof AnalysisSnapshotIntegrityError) return null;
			throw cause;
		});
		if (!snapshot?.result?.analysis) return suppress('publication_unavailable');
		const {
			run,
			result: { instruments, requestedInstrumentIds, analysis }
		} = snapshot;
		const instrument = instruments.find(({ id }) => id === head.instrument_id);
		const row = analysis.instruments.find(
			({ instrument_id }) => instrument_id === head.instrument_id
		);
		const ranking = analysis.rankings.find(
			({ instrument_id }) => instrument_id === head.instrument_id
		);
		const original = analysis.events.find(({ event_id }) => event_id === head.event_id);
		if (
			run.status !== 'complete' ||
			run.market !== 'JP' ||
			run.publishedAt !== head.first_published_at ||
			run.sessionDate !== head.first_session_date ||
			run.inputManifestHash !== head.first_input_manifest_hash ||
			analysis.market !== 'JP' ||
			analysis.session !== run.sessionDate ||
			analysis.strategy_version !== run.strategyVersion ||
			!original ||
			JSON.stringify(original) !== JSON.stringify(event) ||
			event.instrument_id !== head.instrument_id ||
			event.observed_date !== run.sessionDate ||
			event.strategy_version !== run.strategyVersion ||
			event.engine_version !== run.featureVersion ||
			!strategies.has(event.strategy_id) ||
			!event.observed_at ||
			!(
				Date.parse(event.observed_at) <= Date.parse(run.inputCutoffAt) &&
				Date.parse(run.inputCutoffAt) <= publishedAt
			)
		)
			return suppress('publication_unavailable');
		if (row?.candidate?.direction === 'conflict' || ranking?.direction === 'conflict')
			return suppress('conflict');
		if (
			!instrument ||
			instrument.provider !== 'jquants' ||
			instrument.market !== 'JP' ||
			instrument.currency !== 'JPY' ||
			(instrument.asset !== 'stock' && instrument.asset !== 'etf') ||
			!ranking ||
			!row?.candidate ||
			row.eligibility.status !== 'eligible' ||
			ranking.market !== 'JP' ||
			ranking.session !== run.sessionDate ||
			ranking.direction !== event.direction ||
			row.candidate.direction !== event.direction ||
			!ranking.event_ids.includes(event.event_id) ||
			!row.candidate.event_ids.includes(event.event_id) ||
			!ranking.strategy_ids.some((strategy) => strategy === event.strategy_id) ||
			!Number.isSafeInteger(ranking.rank) ||
			ranking.rank < 1
		)
			return suppress('not_ranked');
		const { grade, score, rank } = ranking;
		const directionalScore = row.scores[event.direction];
		if (
			(grade !== 'A' && grade !== 'S') ||
			score === null ||
			!Number.isFinite(score) ||
			score < 80 ||
			score > 100 ||
			event.score !== score ||
			row.candidate.score !== score ||
			row.candidate.grade !== grade ||
			directionalScore.status !== 'scored' ||
			directionalScore.score !== score ||
			directionalScore.grade !== grade
		)
			return suppress('not_strong');
		const evidence = groups
			.flatMap((group) => {
				const points = directionalScore.groups?.[group];
				return typeof points === 'number' && Number.isFinite(points) ? [{ group, points }] : [];
			})
			.slice(0, 3);
		return {
			reason: null,
			cooldownUntil,
			payload: {
				runKey: run.runKey,
				session: run.sessionDate,
				instrumentId: instrument.id,
				symbol: instrument.symbol,
				market: 'JP',
				strategyId: event.strategy_id,
				direction: event.direction,
				score,
				rank,
				grade,
				firstPublishedAt: head.first_published_at,
				asOf: run.inputCutoffAt,
				coverage: { included: instruments.length, requested: requestedInstrumentIds.length },
				evidence
			}
		};
	}
}
