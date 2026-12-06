import type { Market } from '@trendivis/contracts';
import {
	matchesV03Screen,
	parseV03ScreenQuery,
	V03ScreenValidationError,
	type V03InstrumentAnalysis,
	type V03MarketAnalysis,
	type V03ScreenQuery
} from '@trendivis/core';

const MAX_SAVED_SCREENS = 20;
const MAX_NAME_LENGTH = 48;
const QUERY_VERSION = 'v1';

export interface SavedV03Screen {
	name: string;
	query: string;
}

function screenName(value: unknown) {
	const name = typeof value === 'string' ? value.trim() : '';
	if (!name || [...name].length > MAX_NAME_LENGTH || /\p{Cc}/u.test(name)) {
		throw new V03ScreenValidationError('Use a screen name between 1 and 48 characters');
	}
	return name;
}

export class FixtureScreenStore {
	private readonly db: Pick<D1Database, 'prepare'>;

	constructor(db: Pick<D1Database, 'prepare'>) {
		this.db = db;
	}

	async save(market: Market, name: unknown, query: unknown): Promise<SavedV03Screen> {
		const label = screenName(name);
		const validated = parseV03ScreenQuery(query);
		const row = await this.db
			.prepare(
				`INSERT INTO analysis_saved_screens (market, name, query_version, query_json, updated_at)
			 SELECT ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
			 WHERE EXISTS (SELECT 1 FROM analysis_saved_screens WHERE market = ? AND name = ?)
			    OR (SELECT count(*) FROM analysis_saved_screens WHERE market = ?) < ?
			 ON CONFLICT (market, name) DO UPDATE SET
			   query_version = excluded.query_version,
			   query_json = excluded.query_json,
			   updated_at = excluded.updated_at
			 RETURNING name, query_json AS query`
			)
			.bind(
				market,
				label,
				validated.version,
				JSON.stringify(validated),
				market,
				label,
				market,
				MAX_SAVED_SCREENS
			)
			.first<SavedV03Screen>();
		if (!row) {
			throw new V03ScreenValidationError(`Save up to ${MAX_SAVED_SCREENS} screens per market`);
		}
		return { name: row.name, query: row.query };
	}

	async list(market: Market): Promise<SavedV03Screen[]> {
		const { results } = await this.db
			.prepare(
				`SELECT name, query_json AS query
			 FROM analysis_saved_screens
			 WHERE market = ? AND query_version = ?
			 ORDER BY updated_at DESC, name ASC
			 LIMIT ?`
			)
			.bind(market, QUERY_VERSION, MAX_SAVED_SCREENS)
			.all<SavedV03Screen>();
		return results.map(({ name, query }) => ({ name, query }));
	}
}

export type V03ScreenInstrument = V03InstrumentAnalysis & { rank: number | null };

export function selectV03ScreenInstruments(
	analysis: V03MarketAnalysis,
	query: V03ScreenQuery
): V03ScreenInstrument[] {
	const ranks = new Map(analysis.rankings.map(({ instrument_id, rank }) => [instrument_id, rank]));
	return analysis.instruments
		.filter(({ snapshot, eligibility }) => snapshot !== null && eligibility.status === 'eligible')
		.map((row) => ({ ...row, rank: ranks.get(row.instrument_id) ?? null }))
		.filter((row) => matchesV03Screen(query, row))
		.sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER));
}
