import {
	isProviderSession,
	type EodhdSplitEvent,
	type EodhdSplitObservation
} from '@trendivis/providers';
import { sha256 } from './v03/artifacts.ts';

const dayMs = 86_400_000;
const maxDays = 5 * 366;

export type MarketSplitSnapshot = EodhdSplitObservation & { revision: string };

interface SplitRow {
	revision: string;
	from_session: string;
	to_session: string;
	events_json: string;
	observed_at: string;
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

export class MarketSplitStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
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
		return row
			? {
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
				}
			: null;
	}
}
