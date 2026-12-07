import assert from 'node:assert/strict';
import { mergeV03RankedChunks } from '@trendivis/core';
import {
	ANALYSIS_PREFIX,
	readArtifact,
	type AnalysisBucket
} from '../apps/web/src/lib/server/v03/artifacts.ts';
import type { AnalysisRun } from '../apps/web/src/lib/server/v03/batch.ts';
import {
	chunkedManifestKey,
	rankedPartScope,
	type ChunkedWatchlistManifest,
	type StoredRankedWatchlistPart
} from '../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';
import type {
	WatchlistAnalysisPublication,
	WatchlistStoredPublication
} from '../apps/web/src/lib/server/v03/watchlist-workspace.ts';

/** Reconstruct the complete result for a local benchmark or regression test. */
export async function reconstructWatchlistPublication(
	db: D1Database,
	bucket: AnalysisBucket,
	run: AnalysisRun,
	stored: WatchlistStoredPublication,
	input?: ChunkedWatchlistManifest
): Promise<WatchlistAnalysisPublication> {
	if (!('format' in stored)) return stored;
	assert.ok(
		stored.format === 'watchlist-indexed-v1',
		'Reconstruction requires a complete publication'
	);
	assert.equal(stored.manifestHash, run.inputManifestHash);
	const manifest =
		input ?? (await readArtifact<ChunkedWatchlistManifest>(bucket, chunkedManifestKey(run)));
	assert.equal(stored.partCount, manifest.parts.length);
	const { results } = await db
		.prepare(
			`SELECT part_index, artifact_sha256, receipt_sha256 FROM watchlist_ranked_parts
		WHERE run_key = ? ORDER BY part_index`
		)
		.bind(run.runKey)
		.all<{ part_index: number; artifact_sha256: string; receipt_sha256: string }>();
	assert.equal(results.length, stored.partCount);
	const parts: StoredRankedWatchlistPart[] = [];
	for (const [index, row] of results.entries()) {
		assert.equal(index, row.part_index);
		const prefix = rankedPartScope(run.runKey, index);
		const part = await readArtifact<StoredRankedWatchlistPart>(
			bucket,
			`${ANALYSIS_PREFIX}${prefix}/${row.artifact_sha256}.json.gz`
		);
		assert.equal(part.runKey, run.runKey);
		assert.equal(part.manifestHash, stored.manifestHash);
		assert.equal(part.partIndex, index);
		assert.equal(part.receiptHash, row.receipt_sha256);
		assert.deepEqual(
			part.instruments.map(({ id }) => id),
			manifest.parts[index].map(({ instrumentId }) => instrumentId)
		);
		parts.push(part);
	}
	const analysis = mergeV03RankedChunks(
		parts[0].ranked.context,
		parts.map(({ ranked }) => ranked)
	);
	assert.equal(analysis.rankings.length, run.candidateCount);
	return {
		analysis,
		instruments: parts.flatMap(({ instruments }) => instruments),
		benchmark: manifest.benchmark.instrument,
		requestedInstrumentIds: manifest.requestedInstrumentIds,
		exclusions: manifest.exclusions,
		historyParts: parts.map(({ partIndex, historyKey }) => ({ partIndex, historyKey })),
		partitions: parts.flatMap(({ partitions }) => partitions)
	};
}
