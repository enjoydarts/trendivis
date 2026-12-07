import type { Instrument } from '@trendivis/contracts';
import type { AnalysisRun } from './batch.ts';
import type { WatchlistPreparationExclusion } from './watchlist-preparation.ts';

export interface WatchlistPublicationHeader {
	market: 'JP';
	session: string;
	strategyVersion: string;
	benchmark: Instrument;
	requested: number;
	included: number;
	excludedCount: number;
	researchCandidateIds: string[];
}

interface HeaderRow {
	manifest_sha256: string;
	benchmark_json: string;
	requested_count: number;
	included_count: number;
	excluded_count: number;
	research_ids_json: string;
}

interface PublicationPart {
	partIndex: number;
	artifactHash: string;
	researchIds: string[];
}

export const publicationExclusionsPageSize = 50;

export class WatchlistPublicationIndex {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async stageParts(runKey: string, parts: PublicationPart[]) {
		const rows = JSON.stringify(parts);
		const source = `FROM json_each(?2) AS entry
			JOIN watchlist_ranking_parts AS canonical ON canonical.run_key = ?1
				AND canonical.part_index = json_extract(entry.value,'$.partIndex')
				AND canonical.artifact_sha256 = json_extract(entry.value,'$.artifactHash')`;
		const [, verified] = await this.db.batch<{ part_index: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_publication_parts (run_key, part_index, artifact_sha256, research_ids_json)
				SELECT canonical.run_key, canonical.part_index, canonical.artifact_sha256,
					json_extract(entry.value,'$.researchIds') ${source}
				WHERE NOT EXISTS (
					SELECT 1 FROM watchlist_publication_headers WHERE run_key = ?1
				) AND json_array_length(entry.value,'$.researchIds') = (
					SELECT count(DISTINCT value) FROM json_each(entry.value,'$.researchIds')
				) AND NOT EXISTS (
					SELECT 1 FROM json_each(entry.value,'$.researchIds') AS research
					WHERE NOT EXISTS (
						SELECT 1 FROM watchlist_ranking_rows AS row
						WHERE row.run_key = canonical.run_key AND row.part_index = canonical.part_index
							AND row.instrument_id = research.value
							AND row.direction IN ('bull', 'bear')
							AND json_extract(row.payload_json,'$.ranking.grade') IN ('S', 'A')
							AND json_extract(row.payload_json,'$.ranking.research_eligible') = 1
					)
				) ON CONFLICT (run_key, part_index) DO NOTHING`
				)
				.bind(runKey, rows),
			this.db
				.prepare(
					`SELECT part.part_index ${source}
				JOIN watchlist_publication_parts AS part USING (run_key, part_index, artifact_sha256)
				WHERE part.research_ids_json = json_extract(entry.value,'$.researchIds')`
				)
				.bind(runKey, rows)
		]);
		if (verified.results.length !== parts.length)
			throw new Error('Watchlist publication metadata does not match the ranked part');
	}

	async seal(
		run: AnalysisRun,
		benchmark: Instrument,
		requestedCount: number,
		exclusions: readonly WatchlistPreparationExclusion[],
		partCount: number
	) {
		const args = [
			run.runKey,
			run.inputManifestHash,
			JSON.stringify(benchmark),
			requestedCount,
			partCount,
			JSON.stringify(exclusions)
		];
		const header = `run_key = ?1 AND manifest_sha256 = ?2 AND benchmark_json = ?3
			AND requested_count = ?4 AND excluded_count = json_array_length(?6)`;
		const [, , verified] = await this.db.batch<{ run_key: string }>([
			this.db
				.prepare(
					`WITH research AS (
					SELECT row.instrument_id FROM watchlist_publication_parts AS part
					JOIN json_each(part.research_ids_json) AS eligible
					JOIN watchlist_ranking_rows AS row ON row.run_key = part.run_key
						AND row.part_index = part.part_index AND row.instrument_id = eligible.value
					WHERE part.run_key = ?1 AND row.rank IS NOT NULL
					ORDER BY (json_extract(row.payload_json,'$.ranking.grade') = 'S') DESC, row.rank
					LIMIT 5
				)
				INSERT INTO watchlist_publication_headers
					(run_key, manifest_sha256, benchmark_json, requested_count, included_count, excluded_count, research_ids_json)
				SELECT run.run_key, ?2, ?3, ?4, run.eligible_count, json_array_length(?6),
					(SELECT json_group_array(instrument_id) FROM research)
				FROM analysis_runs AS run JOIN watchlist_ranking_indexes AS ranked USING (run_key)
				WHERE run.run_key = ?1 AND run.input_manifest_hash = ?2 AND ranked.part_count = ?5
					AND run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'
					AND ?5 = (
						SELECT count(*) FROM watchlist_publication_parts AS part
						JOIN watchlist_ranking_parts AS canonical USING (run_key, part_index, artifact_sha256)
						WHERE part.run_key = ?1 AND part.part_index BETWEEN 0 AND ?5 - 1
					)
				ON CONFLICT (run_key) DO NOTHING`
				)
				.bind(...args),
			this.db
				.prepare(
					`INSERT INTO watchlist_publication_exclusions (run_key, position, instrument_id, reason)
				SELECT ?1, entry.key + 1, json_extract(entry.value,'$.instrumentId'), json_extract(entry.value,'$.reason')
				FROM json_each(?6) AS entry
				WHERE EXISTS (SELECT 1 FROM watchlist_publication_headers WHERE ${header})
				ON CONFLICT (run_key, position) DO NOTHING`
				)
				.bind(...args),
			this.db
				.prepare(
					`SELECT run_key FROM watchlist_publication_headers WHERE ${header}
				AND excluded_count = (SELECT count(*) FROM watchlist_publication_exclusions WHERE run_key = ?1)
				AND NOT EXISTS (
					SELECT 1 FROM json_each(?6) AS entry WHERE NOT EXISTS (
						SELECT 1 FROM watchlist_publication_exclusions AS stored
						WHERE stored.run_key = ?1 AND stored.position = entry.key + 1
							AND stored.instrument_id = json_extract(entry.value,'$.instrumentId')
							AND stored.reason = json_extract(entry.value,'$.reason')
					)
				)`
				)
				.bind(...args)
		]);
		if (verified.results.length !== 1)
			throw new Error('Watchlist publication header is incomplete');
	}

	header(runKey: string) {
		return this.db
			.prepare(
				`SELECT header.manifest_sha256, header.benchmark_json, header.requested_count,
				header.included_count, header.excluded_count, header.research_ids_json
			FROM watchlist_publication_headers AS header
			JOIN analysis_runs AS run USING (run_key)
			WHERE header.run_key = ?1 AND run.status = 'complete' AND run.published_at IS NOT NULL`
			)
			.bind(runKey)
			.first<HeaderRow>();
	}

	async exclusions(runKey: string, after: number) {
		const { results } = await this.db
			.prepare(
				`SELECT position, instrument_id, reason FROM watchlist_publication_exclusions
			WHERE run_key = ?1 AND position > ?2 ORDER BY position LIMIT ?3`
			)
			.bind(runKey, after, publicationExclusionsPageSize + 1)
			.all<{ position: number; instrument_id: string; reason: string }>();
		const page = results.slice(0, publicationExclusionsPageSize);
		return {
			items: page.map(({ instrument_id, reason }) => ({ instrumentId: instrument_id, reason })),
			nextAfter: results.length > page.length ? page.at(-1)!.position : null
		};
	}

	locateInstrument(runKey: string, instrumentId: string) {
		return this.db
			.prepare(
				`SELECT input.part_index, ranked.artifact_sha256, ranked.receipt_sha256, candidate.rank
			FROM watchlist_rank_inputs AS input
			JOIN watchlist_rank_parts AS receipt USING (run_key, part_index)
			JOIN watchlist_ranked_parts AS ranked USING (run_key, part_index)
			JOIN watchlist_publication_parts AS part ON part.run_key = ranked.run_key
				AND part.part_index = ranked.part_index AND part.artifact_sha256 = ranked.artifact_sha256
			LEFT JOIN watchlist_ranking_rows AS candidate ON candidate.run_key = input.run_key
				AND candidate.instrument_id = input.instrument_id AND candidate.part_index = input.part_index
			WHERE input.run_key = ?1 AND input.instrument_id = ?2 AND ranked.receipt_sha256 = receipt.artifact_sha256`
			)
			.bind(runKey, instrumentId)
			.first<{
				part_index: number;
				artifact_sha256: string;
				receipt_sha256: string;
				rank: number | null;
			}>();
	}
}
