import type { Bar, Instrument, Session, SignalEvent } from '@trendivis/contracts';
import { evaluateV03Backtest } from '@trendivis/core';
import { exchangeCalendarCoverage, normalizeJapaneseSplitHistory } from '@trendivis/providers';
import { MarketImportStore } from '../market-import-store.ts';
import { writeArtifact, type AnalysisBucket } from './artifacts.ts';
import { PrivateWatchlistAvailability } from './private-watchlist-availability.ts';
import { privateWatchlistEntrySchedule } from './private-watchlist-entry.ts';
import { AnalysisRequestError } from './workspace.ts';

const horizons = [1, 5, 20, 60] as const;
type Horizon = (typeof horizons)[number];
type Status = 'pending' | 'completed' | 'unfilled' | 'missing' | 'censored';
const hour = 3_600_000;
const confirmationDelay = 1.5 * hour;
const priceWindow = 48 * hour;
const evaluationLease = 15 * 60_000;
const historyPartSize = 12;
const descriptiveLookback = 30;
const maximumPageSize = 50;
const policyVersion = 'jp-watchlist-prospective-v1';
const cutoffAfter = (time: string, ms: number) => new Date(Date.parse(time) + ms).toISOString();

interface SignalRow {
	event_id: string;
	instrument_id: string;
	first_run_key: string;
	first_published_at: string;
	first_input_manifest_hash: string;
	first_session_date: string;
	event_json: string;
}

interface Plan {
	horizon: Horizon;
	entry_date: string | null;
	exit_date: string | null;
	due_at: string | null;
}

interface Task extends SignalRow, Plan {
	due_at: string;
	entry_date: string;
	exit_date: string;
}

interface OutcomeView {
	sessions: Horizon;
	status: Status;
	reason: string | null;
	entryDate: string | null;
	exitDate: string | null;
	directionalReturnPct: number | null;
	benchmarkExcessPct: number | null;
	closeToClosePct: number | null;
	mfePct: number | null;
	maePct: number | null;
}

export interface PrivateWatchlistOutcomeView {
	eventId: string;
	instrumentId: string;
	strategyId: string;
	direction: SignalEvent['direction'];
	signalDate: string;
	observedDate: string;
	firstPublishedAt: string;
	firstRunKey: string;
	horizons: OutcomeView[];
}

export interface PrivateWatchlistOutcomeCursor {
	instrumentId: string;
	eventId: string;
}

interface OutcomePageOptions {
	after?: PrivateWatchlistOutcomeCursor;
	before?: PrivateWatchlistOutcomeCursor;
	limit: number;
}

type OutcomeRow = SignalRow & (Plan | { horizon: null }) & { outcome_json: string | null };

function pending(sessions: Horizon, plan?: Plan): OutcomeView {
	return {
		sessions,
		status: 'pending',
		reason: plan ? (plan.due_at ? 'awaiting_price_window' : 'awaiting_calendar') : null,
		entryDate: plan?.entry_date ?? null,
		exitDate: plan?.exit_date ?? null,
		directionalReturnPct: null,
		benchmarkExcessPct: null,
		closeToClosePct: null,
		mfePct: null,
		maePct: null
	};
}

function eventFrom(row: SignalRow): SignalEvent {
	return JSON.parse(row.event_json) as SignalEvent;
}

function outcomeViews(rows: OutcomeRow[]): PrivateWatchlistOutcomeView[] {
	const byEvent = new Map<string, PrivateWatchlistOutcomeView>();
	for (const row of rows) {
		let view = byEvent.get(row.event_id);
		if (!view) {
			const event = eventFrom(row);
			view = {
				eventId: row.event_id,
				instrumentId: row.instrument_id,
				strategyId: event.strategy_id,
				direction: event.direction,
				signalDate: event.event_date,
				observedDate: event.observed_date,
				firstPublishedAt: row.first_published_at,
				firstRunKey: row.first_run_key,
				horizons: horizons.map((horizon) => pending(horizon))
			};
			byEvent.set(row.event_id, view);
		}
		if (row.horizon !== null) {
			view.horizons[horizons.indexOf(row.horizon)] = row.outcome_json
				? (JSON.parse(row.outcome_json) as OutcomeView)
				: pending(row.horizon, row);
		}
	}
	return [...byEvent.values()];
}

function cursorFor(
	view: PrivateWatchlistOutcomeView | undefined
): PrivateWatchlistOutcomeCursor | null {
	return view ? { instrumentId: view.instrumentId, eventId: view.eventId } : null;
}

function splitAdjusted(instrument: Instrument, raw: Bar[]): Bar[] | null {
	const normalized = normalizeJapaneseSplitHistory(instrument, raw);
	if (!normalized) return null;
	const bars: Bar[] = [];
	for (const { session, open, high, low, close, volume, available_at, revision } of normalized) {
		if (open === null || high === null || low === null || close === null) return null;
		bars.push({
			session,
			open,
			high,
			low,
			close,
			volume,
			basis: 'split_adjusted',
			adjustedClose: null,
			availableAt: available_at,
			revision
		});
	}
	return bars;
}

export class PrivateWatchlistOutcomes {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly imports: MarketImportStore;
	private readonly now: () => number;
	private readonly useDatabaseClock: boolean;

	constructor(db: D1Database, bucket: AnalysisBucket, options: { now?: () => number } = {}) {
		this.db = db;
		this.bucket = bucket;
		this.imports = new MarketImportStore(db, bucket);
		this.now = options.now ?? Date.now;
		this.useDatabaseClock = options.now === undefined;
	}

	async page(runKey: string, { after, before, limit }: OutcomePageOptions) {
		const cursor = after ?? before;
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > maximumPageSize ||
			(after && before) ||
			(cursor &&
				(typeof cursor.instrumentId !== 'string' ||
					!cursor.instrumentId ||
					typeof cursor.eventId !== 'string' ||
					!cursor.eventId))
		) {
			throw new AnalysisRequestError(400, 'outcome_cursor', 'Invalid watchlist outcome page');
		}
		await this.requirePublishedRun(runKey);
		if (
			cursor &&
			!(await this.db
				.prepare(
					`SELECT 1 AS found FROM private_watchlist_outcome_entries
			WHERE run_key = ? AND instrument_id = ? AND event_id = ?`
				)
				.bind(runKey, cursor.instrumentId, cursor.eventId)
				.first<number>('found'))
		) {
			throw new AnalysisRequestError(
				400,
				'outcome_cursor',
				'Cursor belongs to another watchlist outcome page'
			);
		}
		const order = before ? 'DESC' : 'ASC';
		const boundary = cursor ? `AND (instrument_id, event_id) ${before ? '<' : '>'} (?, ?)` : '';
		const { results } = await this.db
			.prepare(
				`WITH entries AS MATERIALIZED (
				SELECT instrument_id, event_id FROM private_watchlist_outcome_entries
				WHERE run_key = ? ${boundary}
				ORDER BY instrument_id ${order}, event_id ${order} LIMIT ?
			)
			SELECT signal.*, evaluation.horizon, evaluation.due_at, evaluation.entry_date, evaluation.exit_date, evaluation.outcome_json
			FROM entries
			JOIN private_watchlist_signals AS signal ON signal.event_id = entries.event_id
			LEFT JOIN private_watchlist_evaluations AS evaluation ON evaluation.event_id = entries.event_id
			ORDER BY entries.instrument_id ${order}, entries.event_id ${order}, evaluation.horizon`
			)
			.bind(runKey, ...(cursor ? [cursor.instrumentId, cursor.eventId] : []), limit + 1)
			.all<OutcomeRow>();
		const views = outcomeViews(results);
		const extra = views.length > limit;
		const items = views.slice(0, limit);
		if (before) items.reverse();
		return {
			items,
			prevCursor: (before ? extra : after) ? cursorFor(items[0]) : null,
			nextCursor: before || extra ? cursorFor(items.at(-1)) : null
		};
	}

	async canAdvance(runKey: string): Promise<boolean> {
		await this.requirePublishedRun(runKey);
		const pending = await this.db
			.prepare(
				`SELECT 1 AS found FROM private_watchlist_outcome_entries AS entry
			WHERE entry.run_key = ?1 AND (
				EXISTS (SELECT 1 FROM private_watchlist_evaluations AS task
					WHERE task.event_id = entry.event_id AND task.status = 'pending')
				OR (SELECT count(*) FROM private_watchlist_evaluations WHERE event_id = entry.event_id) < ?2
			) LIMIT 1`
			)
			.bind(runKey, horizons.length)
			.first<number>('found');
		return pending === 1;
	}

	async list(runKey: string): Promise<PrivateWatchlistOutcomeView[]> {
		const { results } = await this.db
			.prepare(
				`SELECT signal.*, evaluation.horizon, evaluation.due_at, evaluation.entry_date, evaluation.exit_date, evaluation.outcome_json
			FROM private_watchlist_run_signals AS link
			JOIN private_watchlist_signals AS signal ON signal.event_id = link.event_id
			LEFT JOIN private_watchlist_evaluations AS evaluation ON evaluation.event_id = signal.event_id
			WHERE link.run_key = ? ORDER BY signal.instrument_id, link.event_id, evaluation.horizon`
			)
			.bind(runKey)
			.all<OutcomeRow>();
		return outcomeViews(results);
	}

	private async requirePublishedRun(runKey: string): Promise<void> {
		if (
			!(await this.db
				.prepare(
					`SELECT 1 AS found FROM analysis_runs WHERE run_key = ? AND source = 'private' AND scope = 'watchlist'
			AND market = 'JP' AND status = 'complete' AND published_at IS NOT NULL`
				)
				.bind(runKey)
				.first<number>('found'))
		) {
			throw new AnalysisRequestError(
				404,
				'outcome_publication',
				'Published watchlist analysis was not found'
			);
		}
	}

	async advance(runKey?: string): Promise<boolean> {
		if (runKey) await this.requirePublishedRun(runKey);
		const now = new Date(this.now()).toISOString();
		const due = await this.db
			.prepare(
				`SELECT signal.*, task.horizon, task.entry_date, task.exit_date, task.due_at
			FROM private_watchlist_evaluations AS task
			JOIN private_watchlist_signals AS signal ON signal.event_id = task.event_id
			WHERE task.status = 'pending' AND task.due_at <= ?1
			AND (task.lease_expires_at IS NULL OR task.lease_expires_at <= ?1) AND (?2 IS NULL OR EXISTS (
				SELECT 1 FROM private_watchlist_run_signals WHERE event_id = signal.event_id AND run_key = ?2
			)) ORDER BY task.due_at, task.event_id, task.horizon LIMIT 1`
			)
			.bind(now, runKey ?? null)
			.first<Task>();
		if (due) {
			const expiresAt = cutoffAfter(now, evaluationLease);
			const lease = await this.db
				.prepare(
					`UPDATE private_watchlist_evaluations SET lease_expires_at = ?1
				WHERE event_id = ?2 AND horizon = ?3 AND status = 'pending' AND due_at = ?4
				AND (lease_expires_at IS NULL OR lease_expires_at <= ?5) RETURNING event_id`
				)
				.bind(expiresAt, due.event_id, due.horizon, due.due_at, now)
				.first<string>('event_id');
			if (lease) await this.evaluate(due, expiresAt);
			return true;
		}
		const { from, to } = exchangeCalendarCoverage('JP');
		const next = await this.db
			.prepare(
				`SELECT signal.* FROM private_watchlist_signals AS signal
			WHERE first_published_at <= ?1 AND (?2 IS NULL OR EXISTS (
				SELECT 1 FROM private_watchlist_run_signals WHERE event_id = signal.event_id AND run_key = ?2
			)) AND ((SELECT count(*) FROM private_watchlist_evaluations WHERE event_id = signal.event_id) < ?4
				OR EXISTS (SELECT 1 FROM private_watchlist_evaluations WHERE event_id = signal.event_id
				AND status = 'pending' AND due_at IS NULL AND calendar_coverage <> ?3))
			ORDER BY first_published_at, event_id LIMIT 1`
			)
			.bind(now, runKey ?? null, `${from}/${to}`, horizons.length)
			.first<SignalRow>();
		if (!next) return false;
		await this.plan(next);
		return true;
	}

	private async plan(signal: SignalRow) {
		const event = eventFrom(signal);
		const { calendar, entry, coverage } = privateWatchlistEntrySchedule(
			{ eventDate: event.event_date, observedAt: event.observed_at ?? null },
			signal.first_published_at
		);
		const plans = horizons.map((horizon) => {
			const exit = entry < 0 ? null : calendar[entry + horizon - 1];
			return [
				horizon,
				calendar[entry]?.date ?? null,
				exit?.date ?? null,
				exit ? cutoffAfter(exit.closesAt, priceWindow) : null
			];
		});
		await this.db
			.prepare(
				`INSERT INTO private_watchlist_evaluations (event_id, horizon, calendar_coverage, entry_date, exit_date, due_at, status)
			SELECT ?1, json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]'), json_extract(value, '$[2]'),
			  json_extract(value, '$[3]'), 'pending' FROM json_each(?3) WHERE true
			ON CONFLICT (event_id, horizon) DO UPDATE SET calendar_coverage = excluded.calendar_coverage,
			  entry_date = excluded.entry_date, exit_date = excluded.exit_date, due_at = excluded.due_at
			WHERE private_watchlist_evaluations.status = 'pending' AND private_watchlist_evaluations.due_at IS NULL`
			)
			.bind(signal.event_id, coverage, JSON.stringify(plans))
			.run();
	}

	private async history(
		id: string,
		sessions: readonly Session[],
		cutoff: string,
		signalClose?: { date: string; observedAt: string }
	) {
		let instrument: Instrument | null = null;
		const bars: Bar[] = [];
		for (let offset = 0; offset < sessions.length; offset += historyPartSize) {
			const windows = sessions.slice(offset, offset + historyPartSize).map(({ date, closesAt }) => {
				const windowEnd = cutoffAfter(closesAt, priceWindow);
				const notAfter =
					date === signalClose?.date && signalClose.observedAt < windowEnd
						? signalClose.observedAt
						: windowEnd;
				return { session: date, notBefore: cutoffAfter(closesAt, confirmationDelay), notAfter };
			});
			const result = await this.imports.historyAt(id, windows, cutoff);
			if (result?.limited) throw new Error('Stored outcome history was truncated');
			if (result) {
				instrument = result.instrument;
				bars.push(...result.bars);
			}
		}
		return { instrument, bars };
	}

	private async evaluate(task: Task, leaseExpiresAt: string) {
		const event = eventFrom(task);
		const { calendar, entry, coverage } = privateWatchlistEntrySchedule(
			{ eventDate: event.event_date, observedAt: event.observed_at ?? null },
			task.first_published_at
		);
		const exit = entry + task.horizon - 1;
		const exitSession = entry < 0 ? undefined : calendar[exit];
		const dueAt = exitSession ? cutoffAfter(exitSession.closesAt, priceWindow) : null;
		if (
			calendar[entry]?.date !== task.entry_date ||
			exitSession?.date !== task.exit_date ||
			dueAt !== task.due_at
		) {
			await this.db
				.prepare(
					`UPDATE private_watchlist_evaluations SET calendar_coverage = ?, entry_date = ?, exit_date = ?, due_at = ?,
				  lease_expires_at = NULL WHERE event_id = ? AND horizon = ? AND status = 'pending' AND lease_expires_at = ?`
				)
				.bind(
					coverage,
					calendar[entry]?.date ?? null,
					exitSession?.date ?? null,
					dueAt,
					task.event_id,
					task.horizon,
					leaseExpiresAt
				)
				.run();
			return;
		}
		const holding = calendar.slice(entry, exit + 1);
		const signalIndex = calendar.findIndex(({ date }) => date === event.observed_date);
		const signalTime = Date.parse(event.observed_at ?? '');
		const trackSignalClose =
			signalIndex >= 0 &&
			signalIndex < entry &&
			entry - signalIndex <= descriptiveLookback &&
			Number.isFinite(signalTime);
		const stockWindow = trackSignalClose ? calendar.slice(signalIndex, exit + 1) : holding;
		const signalClose = trackSignalClose
			? { date: event.observed_date, observedAt: new Date(signalTime).toISOString() }
			: undefined;
		const [stock, benchmark] = await Promise.all([
			this.history(task.instrument_id, stockWindow, task.due_at, signalClose),
			this.history('jquants:TOPIX', holding, task.due_at)
		]);
		const heldBars = stock.bars.filter(({ session }) => session >= task.entry_date);
		const adjustedPath = stock.instrument && splitAdjusted(stock.instrument, stock.bars);
		const adjusted =
			adjustedPath ?? (stock.instrument && splitAdjusted(stock.instrument, heldBars));
		// Select the signal close at observation time and compare both closes in exit-day share units.
		const initial = adjustedPath?.[0];
		const final = adjustedPath?.at(-1);
		const closeToClosePct =
			trackSignalClose && initial && final && adjustedPath?.length === stockWindow.length
				? ((final.close - initial.close) / initial.close) * 100
				: null;
		const report = evaluateV03Backtest({
			asOf: task.due_at,
			calendar: calendar.slice(0, exit + 1),
			benchmark: benchmark.bars,
			observations: [{ event, publishedAt: task.first_published_at, bars: adjusted ?? [] }]
		});
		const row = report.rows.find(({ horizon }) => horizon === task.horizon);
		if (!row || row.status === 'pending') throw new Error('A due outcome could not be evaluated');
		const first = heldBars[0];
		const entryBar = first?.session === task.entry_date ? first : null;
		const uncertainFill = entryBar && entryBar.low === entryBar.high && (entryBar.volume ?? 0) > 0;
		let outcome: OutcomeView;
		if (uncertainFill) {
			outcome = {
				...pending(task.horizon, task),
				status: 'unfilled',
				reason: 'tradeability_unverified',
				closeToClosePct
			};
		} else if (!adjusted && entryBar) {
			outcome = {
				...pending(task.horizon, task),
				status: 'censored',
				reason: 'price_adjustment_unverified'
			};
		} else {
			outcome = {
				sessions: task.horizon,
				status: row.status === 'complete' ? 'completed' : row.status,
				reason: row.reason,
				entryDate: row.entrySession,
				exitDate: row.exitSession,
				directionalReturnPct: row.directionalReturnPct,
				benchmarkExcessPct: row.benchmarkExcessPct,
				closeToClosePct,
				mfePct: row.mfePct,
				maePct: row.maePct
			};
		}
		const artifact = await writeArtifact(this.bucket, 'private/watchlist/outcomes', {
			policyVersion,
			calendarCoverage: coverage,
			calendar: calendar.slice(0, exit + 1),
			firstRun: task.first_run_key,
			manifestHash: task.first_input_manifest_hash,
			publishedAt: task.first_published_at,
			asOf: task.due_at,
			signalClose,
			priceWindowHours: priceWindow / hour,
			confirmationDelayHours: confirmationDelay / hour,
			event,
			outcome,
			stock: stock.bars,
			benchmark: benchmark.bars,
			costBps: 0,
			slippageBps: 0
		});
		const now = new Date(this.now()).toISOString();
		// A queued D1 write can cross a report cutoff or the evaluation lease expiry.
		const evaluatedAt = this.useDatabaseClock
			? "max(?4, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
			: '?4';
		const settled = await this.db
			.prepare(
				`UPDATE private_watchlist_evaluations SET status = ?1, outcome_json = ?2, artifact_key = ?3,
				  evaluated_at = ${evaluatedAt}, lease_expires_at = NULL
			WHERE event_id = ?5 AND horizon = ?6 AND status = 'pending' AND due_at = ?7
			  AND lease_expires_at = ?8 AND lease_expires_at > ${evaluatedAt}`
			)
			.bind(
				outcome.status,
				JSON.stringify(outcome),
				artifact.key,
				now,
				task.event_id,
				task.horizon,
				task.due_at,
				leaseExpiresAt
			)
			.run();
		if (settled.meta.changes === 1) {
			await new PrivateWatchlistAvailability(this.db, this.now)
				.outcome(task.event_id, task.horizon, artifact.key)
				.catch(() => console.warn({ event: 'watchlist_outcome_witness_failed' }));
		}
	}
}
