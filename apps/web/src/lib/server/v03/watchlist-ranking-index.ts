import type { Instrument } from '@trendivis/contracts';
import type { V03RankedCandidate } from '@trendivis/core';

type Candidate = Omit<V03RankedCandidate, 'rank'>;
export type WatchlistRankingDirection = Candidate['direction'];

export interface WatchlistRankingEntry {
	instrument: Instrument;
	ranking: V03RankedCandidate;
}

interface RankingPart {
	partIndex: number;
	artifactHash: string;
	instruments: readonly Instrument[];
	candidates: readonly Candidate[];
}

// SQLite compares UTF-8 bytes, while the core breaks score ties by JavaScript string order.
function sortId(id: string) {
	let encoded = '';
	for (let i = 0; i < id.length; i++) encoded += id.charCodeAt(i).toString(16).padStart(4, '0');
	return encoded;
}

const partSize = 5;
const maxParts = 800;
const partCountsMatch = `part.candidate_count = (
	SELECT count(*) FROM watchlist_ranking_rows AS row
	WHERE row.run_key = part.run_key AND row.part_index = part.part_index
)`;
const publishedIndex = `FROM watchlist_ranking_indexes AS ready JOIN analysis_runs AS run USING (run_key)
	WHERE ready.run_key = ?1 AND run.source = 'private' AND run.scope = 'watchlist'
		AND run.market = 'JP' AND run.status = 'complete' AND run.published_at IS NOT NULL
		AND run.candidate_count = ready.candidate_count`;

export class WatchlistRankingIndex {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async stage(runKey: string, parts: readonly RankingPart[]) {
		const payload = JSON.stringify(
			parts.map(({ partIndex, artifactHash, instruments, candidates }) => {
				const byId = new Map(instruments.map((instrument) => [instrument.id, instrument]));
				const seen = new Set<string>();
				if (candidates.length > partSize)
					throw new Error('Too many candidates in watchlist ranking part');
				const rows = candidates.map(({ instrument_id: id, score, direction, ...candidate }) => {
					const instrument = byId.get(id);
					if (!instrument || seen.has(id) || instrument.market !== 'JP' || !Number.isFinite(score))
						throw new Error('Invalid candidate in watchlist ranking part');
					seen.add(id);
					return [
						id,
						sortId(id),
						score,
						direction,
						JSON.stringify({
							instrument,
							ranking: { ...candidate, instrument_id: id, score, direction }
						})
					];
				});
				return { partIndex, artifactHash, rows };
			})
		);
		const entries = `json_each(?2) AS entry
			JOIN watchlist_ranked_parts AS canonical
				ON canonical.run_key = ?1 AND canonical.part_index = json_extract(entry.value,'$.partIndex')
					AND canonical.artifact_sha256 = json_extract(entry.value,'$.artifactHash')`;
		const [, , verified] = await this.db.batch<{ part_index: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_ranking_parts (run_key, part_index, artifact_sha256, candidate_count)
					SELECT canonical.run_key, canonical.part_index, canonical.artifact_sha256,
						json_array_length(entry.value,'$.rows')
					FROM ${entries}
					WHERE NOT EXISTS (SELECT 1 FROM watchlist_ranking_indexes WHERE run_key = ?1)
						AND NOT EXISTS (
							SELECT 1 FROM json_each(entry.value,'$.rows') AS row
							WHERE NOT EXISTS (
								SELECT 1 FROM watchlist_rank_inputs AS input
								WHERE input.run_key = canonical.run_key AND input.part_index = canonical.part_index
									AND input.instrument_id = json_extract(row.value,'$[0]')
							)
						)
					ON CONFLICT (run_key, part_index) DO NOTHING`
				)
				.bind(runKey, payload),
			this.db
				.prepare(
					`INSERT INTO watchlist_ranking_rows
						(run_key, instrument_id, part_index, sort_id, score, direction, payload_json)
					SELECT part.run_key, input.instrument_id, part.part_index, json_extract(row.value,'$[1]'),
						json_extract(row.value,'$[2]'), json_extract(row.value,'$[3]'), json_extract(row.value,'$[4]')
					FROM ${entries}
					JOIN watchlist_ranking_parts AS part USING (run_key, part_index, artifact_sha256)
					JOIN json_each(entry.value,'$.rows') AS row
					JOIN watchlist_rank_inputs AS input ON input.run_key = part.run_key
						AND input.part_index = part.part_index AND input.instrument_id = json_extract(row.value,'$[0]')
					WHERE part.candidate_count = json_array_length(entry.value,'$.rows')
						AND NOT EXISTS (SELECT 1 FROM watchlist_ranking_indexes WHERE run_key = ?1)
						AND NOT EXISTS (
							SELECT 1 FROM watchlist_ranking_rows AS existing
							WHERE existing.run_key = part.run_key AND existing.part_index = part.part_index
						)
					ON CONFLICT (run_key, instrument_id) DO NOTHING`
				)
				.bind(runKey, payload),
			this.db
				.prepare(
					`SELECT part.part_index FROM ${entries}
					JOIN watchlist_ranking_parts AS part USING (run_key, part_index, artifact_sha256)
					WHERE part.candidate_count = json_array_length(entry.value,'$.rows') AND ${partCountsMatch}
						AND NOT EXISTS (
							SELECT 1 FROM json_each(entry.value,'$.rows') AS row
							WHERE NOT EXISTS (
								SELECT 1 FROM watchlist_ranking_rows AS stored
								WHERE stored.run_key = part.run_key AND stored.part_index = part.part_index
									AND stored.instrument_id = json_extract(row.value,'$[0]')
									AND stored.payload_json = json_extract(row.value,'$[4]')
							)
						)`
				)
				.bind(runKey, payload)
		]);
		if (verified.results.length !== parts.length)
			throw new Error('Watchlist ranking rows do not cover the ranked part');
	}

	async seal(runKey: string, partCount: number) {
		if (!Number.isSafeInteger(partCount) || partCount < 1 || partCount > maxParts)
			throw new Error('Invalid watchlist ranking part count');
		const [, , ready] = await this.db.batch<{ candidate_count: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_ranking_indexes (run_key, part_count, candidate_count)
					SELECT ranked.run_key, ranked.part_count, COALESCE(SUM(part.candidate_count), 0)
					FROM watchlist_rank_materializations AS ranked
					JOIN watchlist_ranking_parts AS part USING (run_key)
					JOIN watchlist_ranked_parts AS canonical USING (run_key, part_index, artifact_sha256)
					WHERE ranked.run_key = ?1 AND ranked.part_count = ?2 AND ${partCountsMatch}
					GROUP BY ranked.run_key, ranked.part_count
					HAVING count(*) = ?2 AND min(part.part_index) = 0 AND max(part.part_index) = ?2 - 1
					ON CONFLICT (run_key) DO NOTHING`
				)
				.bind(runKey, partCount),
			this.db
				.prepare(
					`WITH unranked AS (
						SELECT run_key FROM watchlist_ranking_indexes WHERE run_key = ?1 AND part_count = ?2
						AND NOT EXISTS (SELECT 1 FROM watchlist_ranking_rows WHERE run_key = ?1 AND rank IS NOT NULL)
					), ranked AS (
						SELECT instrument_id, row_number() OVER (ORDER BY score DESC, sort_id) AS place
						FROM watchlist_ranking_rows JOIN unranked USING (run_key)
					)
					UPDATE watchlist_ranking_rows AS row SET rank = ranked.place
					FROM ranked WHERE row.run_key = ?1 AND row.instrument_id = ranked.instrument_id`
				)
				.bind(runKey, partCount),
			this.db
				.prepare(
					`SELECT candidate_count FROM watchlist_ranking_indexes WHERE run_key = ?1 AND part_count = ?2
					AND candidate_count = (SELECT count(*) FROM watchlist_ranking_rows WHERE run_key = ?1 AND rank IS NOT NULL)`
				)
				.bind(runKey, partCount)
		]);
		return ready.results[0]?.candidate_count ?? null;
	}

	async page(
		runKey: string,
		direction: WatchlistRankingDirection | null,
		after: number,
		limit: number,
		backwards = false
	) {
		const query =
			`SELECT row.rank, row.payload_json FROM watchlist_ranking_rows AS row
			WHERE row.run_key = ?1 AND row.rank ${backwards ? '<' : '>'} ?2
				AND EXISTS (SELECT 1 ${publishedIndex})` +
			(direction ? ' AND row.direction = ?4' : '') +
			` ORDER BY row.rank ${backwards ? 'DESC' : 'ASC'} LIMIT ?3`;
		const [ready, rows] = await this.db.batch([
			this.db.prepare(`SELECT 1 ${publishedIndex}`).bind(runKey),
			this.db.prepare(query).bind(runKey, after, limit, ...(direction ? [direction] : []))
		]);
		if (!ready.results.length) return null;
		return (rows.results as { rank: number; payload_json: string }[]).map(
			({ rank, payload_json }) => {
				const { instrument, ranking } = JSON.parse(payload_json) as {
					instrument: Instrument;
					ranking: Candidate;
				};
				return { instrument, ranking: { ...ranking, rank } } satisfies WatchlistRankingEntry;
			}
		);
	}
}
