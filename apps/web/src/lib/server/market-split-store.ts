import {
	isProviderSession,
	type EodhdSplitEvent,
	type EodhdSplitObservation
} from '@trendivis/providers';
import { sha256 } from './v03/artifacts.ts';
import { utcInstant } from './v03/private-research-report.ts';

const dayMs = 86_400_000;
const maxDays = 5 * 366;

export type MarketSplitSnapshot = EodhdSplitObservation & { revision: string };

export interface MarketSplitAnalysisWindow {
	from: string;
	to: string;
	notBefore: string;
}

export type MarketSplitAnalysisCoverage = MarketSplitSnapshot & {
	observationOrder: number;
	confirmedAt: string | null;
};

interface SplitRow {
	revision: string;
	from_session: string;
	to_session: string;
	events_json: string;
	observed_at: string;
}

interface CoverageRow extends SplitRow {
	observation_order: number;
	confirmed_at: string | null;
}

// Select the newest report that touches the window before checking whether it covers all dates.
// A more recent partial answer must not hide behind an older covering report.
const coverageCandidate = `WITH candidate AS MATERIALIZED (
	SELECT observation.observation_order, observation.observed_at, revision.revision,
		revision.from_session, revision.to_session, revision.events_json
	FROM market_split_observations AS observation
	JOIN market_split_revisions AS revision
		ON revision.instrument_id = observation.instrument_id AND revision.revision = observation.revision
	WHERE observation.instrument_id = ?1 AND observation.observed_at BETWEEN ?2 AND ?3
		AND revision.from_session <= ?5 AND revision.to_session >= ?4
	ORDER BY observation.observed_at DESC, observation.observation_order DESC LIMIT 1
)`;
const coversWindow = 'candidate.from_session <= ?4 AND candidate.to_session >= ?5';
const databaseNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

function storedInstant(value: string, roundUp = false): string | null {
	const canonical = typeof value === 'string' ? utcInstant(value) : null;
	if (!canonical) return null;
	// Observations use milliseconds. A fractional lower bound must not admit an earlier observation.
	const extra = roundUp && canonical.slice(23, 26) !== '000' ? 1 : 0;
	return new Date(Date.parse(canonical) + extra).toISOString();
}

function coverageBindings(instrumentId: string, window: MarketSplitAnalysisWindow, asOf: string) {
	const from = marketSplitRange(window.from, window.to);
	const notBefore = storedInstant(window.notBefore, true);
	const cutoff = storedInstant(asOf);
	if (!from || !notBefore || !cutoff) throw new Error('Invalid split coverage selection');
	return [instrumentId, notBefore, cutoff, from.from, from.to] as const;
}

export function marketSplitRange(from: unknown, to: unknown): { from: string; to: string } | null {
	if (
		!isProviderSession(from) ||
		!isProviderSession(to) ||
		from > to ||
		Date.parse(to) - Date.parse(from) >= maxDays * dayMs
	) {
		return null;
	}
	return { from, to };
}

function validatedEvents(
	events: readonly EodhdSplitEvent[],
	from: string,
	to: string
): EodhdSplitEvent[] {
	let previous = '';
	return events.map(({ session, priceFactor }) => {
		if (
			!isProviderSession(session) ||
			session < from ||
			session > to ||
			session <= previous ||
			!Number.isFinite(priceFactor) ||
			priceFactor <= 0
		) {
			throw new Error('Invalid split event');
		}
		previous = session;
		return { session, priceFactor };
	});
}

function snapshot(instrumentId: string, row: SplitRow): MarketSplitSnapshot {
	return {
		instrumentId,
		from: row.from_session,
		to: row.to_session,
		events: validatedEvents(
			JSON.parse(row.events_json) as EodhdSplitEvent[],
			row.from_session,
			row.to_session
		),
		observedAt: row.observed_at,
		requests: 1,
		revision: row.revision
	};
}

export class MarketSplitStore {
	private readonly db: D1Database;
	private readonly now: () => number;

	constructor(db: D1Database, now = Date.now) {
		this.db = db;
		this.now = now;
	}

	async save(input: EodhdSplitObservation): Promise<MarketSplitSnapshot> {
		const { instrumentId, from, to, requests } = input;
		const time = Date.parse(input.observedAt);
		if (!marketSplitRange(from, to) || !Number.isFinite(time) || requests !== 1)
			throw new Error('Invalid split observation');
		const observedAt = new Date(time).toISOString();
		const events = validatedEvents(input.events, from, to);
		const eventsJson = JSON.stringify(events);
		const revision = await sha256(
			new TextEncoder().encode(JSON.stringify(['eodhd-splits-v1', instrumentId, from, to, events]))
		);
		const results = await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO market_split_revisions (instrument_id, revision, from_session, to_session, events_json)
					VALUES (?, ?, ?, ?, ?) ON CONFLICT (instrument_id, revision) DO NOTHING`
				)
				.bind(instrumentId, revision, from, to, eventsJson),
			this.db
				.prepare(
					`INSERT INTO market_split_observations (instrument_id, revision, observed_at)
					VALUES (?, ?, ?)`
				)
				.bind(instrumentId, revision, observedAt)
		]);
		if (results.some(({ success }) => !success))
			throw new Error('Split observation did not commit');
		return { instrumentId, from, to, events, observedAt, requests, revision };
	}

	async latest(
		instrumentId: string,
		from: string,
		to: string,
		asOf: string
	): Promise<MarketSplitSnapshot | null> {
		const cutoff = Date.parse(asOf);
		if (!marketSplitRange(from, to) || !Number.isFinite(cutoff))
			throw new Error('Invalid split history selection');
		const row = await this.db
			.prepare(
				`SELECT revision.revision, revision.from_session, revision.to_session, revision.events_json,
					observation.observed_at
				FROM market_split_observations AS observation
				JOIN market_split_revisions AS revision
					ON revision.instrument_id = observation.instrument_id AND revision.revision = observation.revision
				WHERE observation.instrument_id = ? AND observation.observed_at <= ?
					AND revision.from_session <= ? AND revision.to_session >= ?
				ORDER BY observation.observed_at DESC, observation.observation_order DESC
				LIMIT 1`
			)
			.bind(instrumentId, new Date(cutoff).toISOString(), from, to)
			.first<SplitRow>();
		return row ? snapshot(instrumentId, row) : null;
	}

	async analysisCoverage(
		instrumentId: string,
		window: MarketSplitAnalysisWindow,
		asOf: string
	): Promise<MarketSplitAnalysisCoverage | null> {
		const bindings = coverageBindings(instrumentId, window, asOf);
		const row = await this.db
			.prepare(
				`${coverageCandidate}
				SELECT candidate.*, confirmation.confirmed_at FROM candidate
				LEFT JOIN market_split_coverage_confirmations AS confirmation
					ON confirmation.observation_order = candidate.observation_order AND confirmation.confirmed_at <= ?3
				WHERE ${coversWindow}`
			)
			.bind(...bindings)
			.first<CoverageRow>();
		return row
			? {
					...snapshot(instrumentId, row),
					observationOrder: row.observation_order,
					confirmedAt: row.confirmed_at
				}
			: null;
	}

	async confirmAnalysisCoverage(
		instrumentId: string,
		window: MarketSplitAnalysisWindow,
		asOf: string,
		observationOrder: number
	): Promise<boolean> {
		if (!Number.isSafeInteger(observationOrder) || observationOrder < 1) return false;
		const bindings = [...coverageBindings(instrumentId, window, asOf), observationOrder];
		const now = new Date(this.now()).toISOString();
		const exactCandidate = `${coversWindow} AND candidate.observation_order = ?6`;
		// The same transaction either records a new confirmation or verifies an idempotent one.
		const [, selected] = await this.db.batch([
			this.db
				.prepare(
					`${coverageCandidate}
					INSERT INTO market_split_coverage_confirmations (observation_order, confirmed_at)
					SELECT candidate.observation_order, max(?7, ${databaseNow}, candidate.observed_at)
					FROM candidate WHERE ${exactCandidate}
					ON CONFLICT (observation_order) DO NOTHING`
				)
				.bind(...bindings, now),
			this.db
				.prepare(
					`${coverageCandidate}
					SELECT candidate.observation_order FROM candidate
					JOIN market_split_coverage_confirmations AS confirmation
						ON confirmation.observation_order = candidate.observation_order
					WHERE ${exactCandidate}`
				)
				.bind(...bindings)
		]);
		return selected.results.length === 1;
	}
}
