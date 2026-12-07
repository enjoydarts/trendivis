import type { V03RankPair } from '@trendivis/core';
import { sha256 } from './artifacts.ts';
import type { WatchlistChunkResultRef } from './watchlist-chunk-results.ts';

interface RankInput {
	relativeStrength: number | null;
	returns: readonly [number, number] | null;
}

export interface WatchlistRankInput {
	readonly id: string;
	readonly currentRankInput: RankInput | null;
	readonly previousRankInput: RankInput | null;
}

export type WatchlistRankPhase = 'rank_inputs' | 'ranked_shards';
export const watchlistRankWaveSize = 4;

const digestPattern = /^[a-f0-9]{64}$/;
const maxParts = 800;
const maxPartSize = 5;
const successfulPart = `receipt.run_key = part.run_key AND receipt.part_index = part.part_index
	AND receipt.artifact_sha256 = part.artifact_sha256 AND receipt.failed = 0`;
const completePartInputs = `part.input_count = (
	SELECT COUNT(*) FROM watchlist_rank_inputs AS input
	WHERE input.run_key = part.run_key AND input.part_index = part.part_index
)`;

interface RankRow {
	part_index: number;
	instrument_id: string;
	expected_count: number;
	current_relative: number | null;
	current_momentum: number | null;
	prior_relative: number | null;
	prior_momentum: number | null;
}

function validateRun(runKey: string) {
	if (!digestPattern.test(runKey)) throw new Error('Invalid watchlist rank run key');
}

function validatePart(partIndex: number) {
	if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= maxParts)
		throw new Error('Invalid watchlist rank part index');
}

function validateArtifact(artifactHash: string) {
	if (!digestPattern.test(artifactHash)) throw new Error('Invalid watchlist rank artifact hash');
}

function fields(input: RankInput | null) {
	if (!input) return [null, null, null];
	const { relativeStrength, returns } = input;
	if (
		(relativeStrength !== null && !Number.isFinite(relativeStrength)) ||
		(returns !== null &&
			(!Array.isArray(returns) ||
				returns.length !== 2 ||
				!Number.isFinite(returns[0]) ||
				!Number.isFinite(returns[1])))
	) {
		throw new Error('Invalid watchlist rank inputs');
	}
	return [relativeStrength, returns?.[0] ?? null, returns?.[1] ?? null];
}

// Midpoint percentile uses zero-based first and last tie positions. The second window
// ranks the mean of the two return percentiles, not the raw returns or per-part ranks.
const materializeValues = `WITH pending AS (
	SELECT run_key FROM watchlist_rank_materializations AS ready WHERE ready.run_key = ?1
		AND ready.part_count = ?2 AND NOT EXISTS (
			SELECT 1 FROM watchlist_rank_values AS existing WHERE existing.run_key = ready.run_key
		)
), frames AS (
	SELECT 'current' AS frame, input.instrument_id, input.current_relative AS relative,
		input.current_return20 AS return20, input.current_return60 AS return60
	FROM pending JOIN watchlist_rank_inputs AS input ON input.run_key = pending.run_key
	UNION ALL
	SELECT 'prior', input.instrument_id, input.prior_relative, input.prior_return20, input.prior_return60
	FROM pending JOIN watchlist_rank_inputs AS input ON input.run_key = pending.run_key
), measures AS (
	SELECT frame, instrument_id, 'relative' AS metric, relative AS value FROM frames WHERE relative IS NOT NULL
	UNION ALL
	SELECT frame, instrument_id, 'return20', return20 FROM frames WHERE return20 IS NOT NULL
	UNION ALL
	SELECT frame, instrument_id, 'return60', return60 FROM frames WHERE return60 IS NOT NULL
), metric_stats AS (
	SELECT frame, instrument_id, metric,
		RANK() OVER (PARTITION BY frame, metric ORDER BY value) AS first_rank,
		COUNT(*) OVER (PARTITION BY frame, metric, value) AS tie_count,
		COUNT(*) OVER (PARTITION BY frame, metric) AS population
	FROM measures
), metric_ranks AS (
	SELECT frame, instrument_id, metric,
		(2 * (first_rank - 1) + tie_count - 1) / (2.0 * (population - 1)) AS percentile
	FROM metric_stats WHERE population > 1
), combined AS (
	SELECT frame, instrument_id,
		MAX(CASE WHEN metric = 'relative' THEN percentile END) AS relative,
		(MAX(CASE WHEN metric = 'return20' THEN percentile END) +
			MAX(CASE WHEN metric = 'return60' THEN percentile END)) / 2.0 AS momentum_score
	FROM metric_ranks GROUP BY frame, instrument_id
), momentum_stats AS (
	SELECT frame, instrument_id,
		RANK() OVER (PARTITION BY frame ORDER BY momentum_score) AS first_rank,
		COUNT(*) OVER (PARTITION BY frame, momentum_score) AS tie_count,
		COUNT(*) OVER (PARTITION BY frame) AS population
	FROM combined WHERE momentum_score IS NOT NULL
), ranks AS (
	SELECT frames.frame, frames.instrument_id, combined.relative,
		CASE WHEN population > 1
			THEN (2 * (first_rank - 1) + tie_count - 1) / (2.0 * (population - 1))
		END AS momentum
	FROM frames LEFT JOIN combined USING (frame, instrument_id)
	LEFT JOIN momentum_stats USING (frame, instrument_id)
)
INSERT INTO watchlist_rank_values (
	run_key, instrument_id, current_relative, current_momentum, prior_relative, prior_momentum
)
SELECT ?1, instrument_id,
	MAX(CASE WHEN frame = 'current' THEN relative END),
	MAX(CASE WHEN frame = 'current' THEN momentum END),
	MAX(CASE WHEN frame = 'prior' THEN relative END),
	MAX(CASE WHEN frame = 'prior' THEN momentum END)
FROM ranks GROUP BY instrument_id`;

export class WatchlistRankStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async missingParts(
		runKey: string,
		attempt: number,
		partCount: number,
		phase: WatchlistRankPhase
	) {
		validateRun(runKey);
		const readyPart =
			phase === 'rank_inputs'
				? `SELECT 1 FROM watchlist_rank_parts AS part WHERE ${successfulPart}
					AND ${completePartInputs}`
				: `SELECT 1 FROM watchlist_ranked_parts AS part
					JOIN watchlist_ranking_parts AS projection USING (run_key, part_index, artifact_sha256)
					JOIN watchlist_publication_parts AS publication USING (run_key, part_index, artifact_sha256)
					JOIN watchlist_staged_event_parts AS events USING (run_key, part_index, artifact_sha256)
					WHERE part.run_key = receipt.run_key AND part.part_index = receipt.part_index
						AND part.receipt_sha256 = receipt.artifact_sha256`;
		const { results } = await this.db
			.prepare(
				`SELECT receipt.part_index AS partIndex, receipt.artifact_sha256 AS artifactHash,
					receipt.attempt, count(*) OVER () AS remaining
				FROM watchlist_chunk_results AS receipt
				WHERE receipt.run_key = ?1 AND receipt.failed = 0 AND receipt.attempt <= ?2
					AND receipt.part_index < ?3 AND NOT EXISTS (${readyPart})
				ORDER BY receipt.part_index LIMIT ?4`
			)
			.bind(runKey, attempt, partCount, watchlistRankWaveSize)
			.all<Omit<WatchlistChunkResultRef, 'failed'> & { remaining: number }>();
		const parts: WatchlistChunkResultRef[] = results.map(
			({ partIndex, artifactHash, attempt }) => ({
				partIndex,
				artifactHash,
				attempt,
				failed: false
			})
		);
		return { parts, remaining: results[0]?.remaining ?? 0 };
	}

	async hasPart(runKey: string, partIndex: number, artifactHash: string): Promise<boolean> {
		validateRun(runKey);
		validatePart(partIndex);
		validateArtifact(artifactHash);
		const ready = await this.db
			.prepare(
				`SELECT 1 AS found FROM watchlist_rank_parts AS part
			WHERE part.run_key = ?1 AND part.part_index = ?2 AND part.artifact_sha256 = ?3
				AND EXISTS (SELECT 1 FROM watchlist_chunk_results AS receipt WHERE ${successfulPart})
				AND ${completePartInputs}`
			)
			.bind(runKey, partIndex, artifactHash)
			.first<number>('found');
		return ready === 1;
	}

	async stage(
		runKey: string,
		partIndex: number,
		artifactHash: string,
		inputs: readonly WatchlistRankInput[]
	): Promise<void> {
		validateRun(runKey);
		validatePart(partIndex);
		validateArtifact(artifactHash);
		if (
			!Array.isArray(inputs) ||
			inputs.length < 1 ||
			inputs.length > maxPartSize ||
			new Set(inputs.map(({ id }) => id)).size !== inputs.length ||
			inputs.some(({ id }) => typeof id !== 'string' || id.length < 1 || id.length > 250)
		)
			throw new Error('Invalid watchlist rank part inputs');
		const encoded = JSON.stringify(
			[...inputs]
				.sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)))
				.map(({ id, currentRankInput, previousRankInput }) => [
					id,
					...fields(currentRankInput),
					...fields(previousRankInput)
				])
		);
		const inputHash = await sha256(new TextEncoder().encode(encoded));
		const matchingPart = `part.run_key = ?1 AND part.part_index = ?2
			AND part.artifact_sha256 = ?3 AND part.input_sha256 = ?4`;
		const [, , confirmed] = await this.db.batch<{ found: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_rank_parts (run_key, part_index, artifact_sha256, input_sha256, input_count)
				SELECT ?1, ?2, ?3, ?4, ?6 FROM analysis_runs AS run JOIN watchlist_chunk_results AS receipt
					ON receipt.run_key = run.run_key AND receipt.part_index = ?2 AND receipt.artifact_sha256 = ?3
					AND receipt.failed = 0 AND receipt.attempt <= run.attempts
				WHERE run.run_key = ?1 AND run.source = 'private' AND run.scope = 'watchlist'
					AND NOT EXISTS (SELECT 1 FROM watchlist_rank_materializations WHERE run_key = ?1)
					AND ?6 = (
						SELECT COUNT(*) FROM json_each(run.eligible_ids_json) AS eligible
						WHERE eligible.value IN (SELECT json_extract(value, '$[0]') FROM json_each(?5))
					)
					AND NOT EXISTS (
						SELECT 1 FROM watchlist_rank_inputs AS existing
						WHERE existing.run_key = ?1 AND existing.part_index <> ?2
							AND existing.instrument_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?5))
					)
				ON CONFLICT (run_key, part_index) DO NOTHING`
				)
				.bind(runKey, partIndex, artifactHash, inputHash, encoded, inputs.length),
			this.db
				.prepare(
					`INSERT INTO watchlist_rank_inputs (
					run_key, instrument_id, part_index, current_relative, current_return20, current_return60,
					prior_relative, prior_return20, prior_return60
				)
				SELECT part.run_key, json_extract(input.value, '$[0]'), part.part_index,
					json_extract(input.value, '$[1]'), json_extract(input.value, '$[2]'), json_extract(input.value, '$[3]'),
					json_extract(input.value, '$[4]'), json_extract(input.value, '$[5]'), json_extract(input.value, '$[6]')
				FROM watchlist_rank_parts AS part, json_each(?5) AS input
				WHERE ${matchingPart} AND NOT EXISTS (
					SELECT 1 FROM watchlist_rank_inputs
					WHERE run_key = part.run_key AND part_index = part.part_index
				) AND NOT EXISTS (SELECT 1 FROM watchlist_rank_materializations WHERE run_key = ?1)
					AND EXISTS (SELECT 1 FROM watchlist_chunk_results AS receipt WHERE ${successfulPart})`
				)
				.bind(runKey, partIndex, artifactHash, inputHash, encoded),
			this.db
				.prepare(
					`SELECT 1 AS found FROM watchlist_rank_parts AS part WHERE ${matchingPart}
					AND ${completePartInputs}
					AND EXISTS (SELECT 1 FROM watchlist_chunk_results AS receipt WHERE ${successfulPart})`
				)
				.bind(runKey, partIndex, artifactHash, inputHash)
		]);
		if (!confirmed.results.length)
			throw new Error('Watchlist rank inputs do not match the canonical successful part');
	}

	async materialize(runKey: string, expectedParts: number): Promise<boolean> {
		validateRun(runKey);
		if (!Number.isSafeInteger(expectedParts) || expectedParts < 1 || expectedParts > maxParts)
			throw new Error('Invalid watchlist rank part count');
		const [, , ready] = await this.db.batch<{ found: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_rank_materializations (run_key, part_count)
				SELECT run.run_key, ?2 FROM analysis_runs AS run
				WHERE run.run_key = ?1 AND run.source = 'private' AND run.scope = 'watchlist'
					AND NOT EXISTS (SELECT 1 FROM watchlist_rank_materializations WHERE run_key = ?1)
					AND run.eligible_count BETWEEN 1 AND ${maxParts * maxPartSize}
					AND ?2 = (
						SELECT COUNT(*) FROM watchlist_rank_parts AS part
						WHERE part.run_key = ?1 AND part.part_index < ?2 AND ${completePartInputs}
							AND EXISTS (
								SELECT 1 FROM watchlist_chunk_results AS receipt WHERE ${successfulPart}
									AND receipt.attempt <= run.attempts
							)
					)
					AND NOT EXISTS (
						SELECT 1 FROM watchlist_rank_parts WHERE run_key = ?1 AND part_index >= ?2
					)
					AND NOT EXISTS (
						SELECT 1 FROM watchlist_chunk_results
						WHERE run_key = ?1 AND part_index >= ?2 AND failed = 0
					)
					AND run.eligible_count = (SELECT COUNT(*) FROM watchlist_rank_inputs WHERE run_key = ?1)
					AND NOT EXISTS (
						SELECT 1 FROM json_each(run.eligible_ids_json) AS eligible
						WHERE NOT EXISTS (
							SELECT 1 FROM watchlist_rank_inputs AS input
							WHERE input.run_key = ?1 AND input.instrument_id = eligible.value
						)
					)`
				)
				.bind(runKey, expectedParts),
			this.db.prepare(materializeValues).bind(runKey, expectedParts),
			this.db
				.prepare(
					'SELECT 1 AS found FROM watchlist_rank_materializations WHERE run_key = ? AND part_count = ?'
				)
				.bind(runKey, expectedParts)
		]);
		return ready.results.length === 1;
	}

	async forPart(runKey: string, partIndex: number): Promise<Map<string, V03RankPair>> {
		return (await this.forParts(runKey, [partIndex])).get(partIndex)!;
	}

	async forParts(
		runKey: string,
		partIndices: readonly number[]
	): Promise<Map<number, Map<string, V03RankPair>>> {
		validateRun(runKey);
		if (
			partIndices.length < 1 ||
			partIndices.length > watchlistRankWaveSize ||
			new Set(partIndices).size !== partIndices.length
		) {
			throw new Error('Choose one to four distinct watchlist rank parts');
		}
		partIndices.forEach(validatePart);
		const { results } = await this.db
			.prepare(
				`SELECT input.part_index, input.instrument_id, part.input_count AS expected_count,
				rank.current_relative, rank.current_momentum, rank.prior_relative, rank.prior_momentum
			FROM watchlist_rank_materializations AS ready
			JOIN watchlist_rank_inputs AS input ON input.run_key = ready.run_key
				AND input.part_index IN (SELECT value FROM json_each(?2))
			JOIN watchlist_rank_values AS rank ON rank.run_key = input.run_key AND rank.instrument_id = input.instrument_id
			JOIN watchlist_rank_parts AS part ON part.run_key = input.run_key AND part.part_index = input.part_index
			WHERE ready.run_key = ?1 AND input.part_index < ready.part_count AND ${completePartInputs}`
			)
			.bind(runKey, JSON.stringify(partIndices))
			.all<RankRow>();
		const expected = new Map<number, number>();
		const parts = new Map(partIndices.map((index) => [index, new Map<string, V03RankPair>()]));
		for (const row of results) {
			expected.set(row.part_index, row.expected_count);
			parts.get(row.part_index)?.set(row.instrument_id, {
				current: {
					relative_strength_percentile: row.current_relative,
					momentum_percentile: row.current_momentum
				},
				previous: {
					relative_strength_percentile: row.prior_relative,
					momentum_percentile: row.prior_momentum
				}
			});
		}
		for (const [index, ranks] of parts) {
			if (ranks.size !== expected.get(index))
				throw new Error('Watchlist rank part is not materialized');
		}
		return parts;
	}
}
