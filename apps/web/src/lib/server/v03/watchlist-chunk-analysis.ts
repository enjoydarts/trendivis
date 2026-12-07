import type { Instrument } from '@trendivis/contracts';
import {
	finalizeV03Market,
	finalizeV03RankedChunk,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG,
	type V03AnalysisConfig,
	type V03MarketAnalysis,
	type V03MarketChunk,
	type V03RankedMarketChunk
} from '@trendivis/core';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import { ANALYSIS_PREFIX, readArtifact, writeArtifact, type AnalysisBucket } from './artifacts.ts';
import type {
	AnalysisBatchResult,
	AnalysisCompactBatchResult,
	AnalysisCompactPartialBatchResult,
	AnalysisRun
} from './batch.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import { privateRunArtifactBucket, PrivateRunArtifactLeaseError } from './private-run-artifacts.ts';
import { buildPrivateResearchEvidenceInput } from './private-research-report.ts';
import {
	WatchlistChunkResultStore,
	type WatchlistChunkResultRef
} from './watchlist-chunk-results.ts';
import type {
	PrivateWatchlistPreparationStore,
	WatchlistChunkPlan,
	WatchlistInputRef
} from './watchlist-preparation.ts';
import {
	watchlistRankWaveSize,
	WatchlistRankStore,
	type WatchlistRankPhase
} from './watchlist-rank-store.ts';
import { WatchlistRankingIndex } from './watchlist-ranking-index.ts';
import { WatchlistPublicationIndex } from './watchlist-publication-index.ts';
import { WatchlistPublicationEventStore } from './watchlist-publication-events.ts';
import { WatchlistReceiptOutcomeStore } from './watchlist-receipt-outcomes.ts';
import {
	acceptPrivateFeatures,
	AnalysisRequestError,
	persistPartitions,
	type PartitionReference
} from './workspace.ts';

const inputsPerPart = 5;
const concurrentReceiptReads = watchlistRankWaveSize;
export const chunkedWatchlistManifestScope = 'private/watchlist/chunked-raw';

export interface ChunkedWatchlistManifest {
	version: 2;
	market: 'JP';
	session: string;
	asOf: string;
	strategy: V03AnalysisConfig;
	benchmark: { instrument: Instrument; ref: WatchlistInputRef<'benchmark'> };
	requestedInstrumentIds: string[];
	exclusions: WatchlistChunkPlan['exclusions'];
	parts: WatchlistInputRef<'stock'>[][];
}

export interface ChunkedWatchlistPublication {
	analysis: V03MarketAnalysis;
	instruments: Instrument[];
	benchmark: Instrument;
	requestedInstrumentIds: string[];
	exclusions: WatchlistChunkPlan['exclusions'];
	historyParts: { partIndex: number; historyKey: string }[];
	partitions: PartitionReference[];
}

export interface WatchlistFinalizationProgress {
	state: 'finalizing';
	phase: WatchlistRankPhase | 'partial_summary';
	manifestHash: string;
	partCount: number;
	completedParts: number;
}

type ChunkedWatchlistCompletion =
	| AnalysisBatchResult<ChunkedWatchlistPublication>
	| AnalysisCompactBatchResult
	| AnalysisCompactPartialBatchResult;

interface StoredWatchlistPart {
	version: 1;
	runKey: string;
	manifestHash: string;
	partIndex: number;
	instruments: Instrument[];
	historyKey: string;
	partitions: PartitionReference[];
	failures: Record<string, string>;
	chunk: V03MarketChunk;
}

export interface StoredRankedWatchlistPart {
	version: 1;
	runKey: string;
	manifestHash: string;
	receiptHash: string;
	partIndex: number;
	instruments: Instrument[];
	historyKey: string;
	partitions: PartitionReference[];
	ranked: V03RankedMarketChunk;
}

export function rankedPartScope(runKey: string, partIndex: number) {
	return `private/watchlist/ranked-parts/${runKey}/${partIndex}`;
}

function receiptScope(runKey: string, partIndex: number) {
	return `private/watchlist/chunks/${runKey}/${partIndex}`;
}

function partIds(refs: readonly WatchlistInputRef<'stock'>[]) {
	return refs.map(({ instrumentId }) => instrumentId);
}

export function chunkedManifestKey(run: AnalysisRun) {
	return `${ANALYSIS_PREFIX}${chunkedWatchlistManifestScope}/${run.inputManifestHash}.json.gz`;
}

function invalidLease(): never {
	throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
}

export function assertWatchlistManifestHash(run: AnalysisRun, supplied: unknown) {
	if (run.inputManifestHash !== supplied) {
		throw new AnalysisRequestError(
			422,
			'invalid_manifest',
			'Worker result belongs to a different analysis input'
		);
	}
}

function incompleteParts(): never {
	throw new AnalysisRequestError(
		409,
		'watchlist_parts_incomplete',
		'Finish every watchlist part before publishing'
	);
}

export class WatchlistChunkAnalysis {
	private readonly db: D1Database;
	private readonly ranks: WatchlistRankStore;
	private readonly rankings: WatchlistRankingIndex;
	private readonly publicationIndex: WatchlistPublicationIndex;
	private readonly publicationEvents: WatchlistPublicationEventStore;
	private readonly checkpoints: WatchlistChunkResultStore;
	private readonly receiptOutcomes: WatchlistReceiptOutcomeStore;
	private readonly bucket: AnalysisBucket;
	private readonly preparation: PrivateWatchlistPreparationStore;

	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		preparation: PrivateWatchlistPreparationStore
	) {
		this.db = db;
		this.ranks = new WatchlistRankStore(db);
		this.rankings = new WatchlistRankingIndex(db);
		this.publicationIndex = new WatchlistPublicationIndex(db);
		this.publicationEvents = new WatchlistPublicationEventStore(db);
		this.checkpoints = new WatchlistChunkResultStore(db);
		this.receiptOutcomes = new WatchlistReceiptOutcomeStore(db);
		this.bucket = bucket;
		this.preparation = preparation;
	}

	async manifestFrom(plan: WatchlistChunkPlan): Promise<ChunkedWatchlistManifest> {
		if (!plan.stocks.length) {
			throw new AnalysisRequestError(
				409,
				'watchlist_no_eligible_inputs',
				'No watchlist stocks have confirmed history for this date'
			);
		}
		const { instrument } = await this.preparation.readInputRef(plan.benchmark);
		const parts: ChunkedWatchlistManifest['parts'] = [];
		for (let start = 0; start < plan.stocks.length; start += inputsPerPart) {
			parts.push(plan.stocks.slice(start, start + inputsPerPart));
		}
		return {
			version: 2,
			market: 'JP',
			session: plan.session,
			asOf: plan.asOf,
			strategy: V03_ANALYSIS_CONFIG,
			benchmark: { instrument, ref: plan.benchmark },
			requestedInstrumentIds: plan.instrumentIds,
			exclusions: plan.exclusions,
			parts
		};
	}

	private async manifest(run: AnalysisRun): Promise<ChunkedWatchlistManifest> {
		const key = chunkedManifestKey(run);
		if (run.manifestKey !== key) {
			throw new AnalysisRequestError(
				409,
				'watchlist_parts_not_available',
				'This run uses one analysis input'
			);
		}
		if (run.featureVersion !== OFFLINE_FEATURE_VERSION) {
			throw new AnalysisRequestError(
				409,
				'unsupported_feature_version',
				'The run requires a different feature version'
			);
		}
		const manifest = await readArtifact<ChunkedWatchlistManifest>(this.bucket, key);
		if (
			manifest.version !== 2 ||
			manifest.market !== run.market ||
			manifest.session !== run.sessionDate ||
			Date.parse(manifest.asOf) !== Date.parse(run.inputCutoffAt) ||
			manifest.strategy.version !== run.strategyVersion ||
			!manifest.parts.length ||
			manifest.parts.some((part) => !part.length || part.length > inputsPerPart) ||
			manifest.parts
				.flat()
				.some(({ calendarHash }) => calendarHash !== manifest.benchmark.ref.calendarHash) ||
			JSON.stringify(partIds(manifest.parts.flat())) !== JSON.stringify(run.eligibleInstrumentIds)
		) {
			throw new Error('Chunked watchlist manifest does not match its run');
		}
		return manifest;
	}

	private async partInput(
		manifest: ChunkedWatchlistManifest,
		index: number
	): Promise<{
		input: MarketAnalysisInput;
		instruments: Instrument[];
	}> {
		const benchmark = await this.preparation.readInputRef(manifest.benchmark.ref);
		const stocks = await Promise.all(
			manifest.parts[index].map((ref) => this.preparation.readInputRef(ref))
		);
		const { calendar, benchmark_bars } = benchmark.input;
		const instruments = stocks.map(({ instrument }) => instrument);
		const series = stocks.flatMap(({ wire }) => wire.instruments);
		if (
			!benchmark_bars ||
			benchmark_bars.length !== calendar.length ||
			benchmark.instrument.id !== manifest.benchmark.instrument.id ||
			Date.parse(benchmark.input.as_of) > Date.parse(manifest.asOf) ||
			calendar.at(-1)?.date !== manifest.session ||
			stocks.some(
				({ session, asOf }) =>
					session !== manifest.session || Date.parse(asOf) > Date.parse(manifest.asOf)
			) ||
			JSON.stringify(series.map(({ id }) => id)) !== JSON.stringify(partIds(manifest.parts[index]))
		) {
			throw new Error('Watchlist part does not match the frozen inputs');
		}
		return {
			instruments,
			input: { as_of: manifest.asOf, calendar, benchmark_bars, instruments: series }
		};
	}

	async input(run: AnalysisRun) {
		const manifest = await this.manifest(run);
		const index = await this.checkpoints.nextUnfinished(
			run.runKey,
			run.attempts,
			manifest.parts.length
		);
		return {
			protocol: 2 as const,
			manifestHash: run.inputManifestHash,
			partCount: manifest.parts.length,
			part: index === null ? null : { index, input: (await this.partInput(manifest, index)).input }
		};
	}

	async submit(run: AnalysisRun, leaseToken: string, result: Record<string, unknown>) {
		assertWatchlistManifestHash(run, result.manifestHash);
		const manifest = await this.manifest(run);
		const { partIndex } = result;
		if (
			typeof partIndex !== 'number' ||
			!Number.isSafeInteger(partIndex) ||
			partIndex < 0 ||
			partIndex >= manifest.parts.length
		) {
			throw new AnalysisRequestError(422, 'invalid_part', 'Choose a part from this watchlist run');
		}
		const prior = await this.checkpoints.get(run.runKey, partIndex, run.attempts);
		if (prior) {
			const ref = await this.commitPart(
				run,
				leaseToken,
				partIndex,
				prior.artifactHash,
				prior.failed
			);
			if (!(await this.receiptOutcomes.has(run.runKey, ref))) {
				const receipt = await this.readReceipt(run, manifest, ref);
				await this.stageReceiptOutcome(run, manifest, ref, receipt);
			}
			return { partIndex };
		}

		const { input, instruments } = await this.partInput(manifest, partIndex);
		const { histories, failures } = acceptPrivateFeatures(
			instruments,
			input,
			result.snapshots,
			result.failures
		);
		const partitions = await persistPartitions(
			this.bucket,
			run,
			histories,
			result.partitions,
			'watchlist'
		);
		const artifacts = privateRunArtifactBucket(this.db, this.bucket, run.runKey, leaseToken);
		const featureArtifact = await writeArtifact(
			artifacts,
			`private/watchlist/features/${run.runKey}/${partIndex}`,
			histories
		).catch((cause) => {
			if (cause instanceof PrivateRunArtifactLeaseError) invalidLease();
			throw cause;
		});
		const receipt: StoredWatchlistPart = {
			version: 1,
			runKey: run.runKey,
			manifestHash: run.inputManifestHash,
			partIndex,
			instruments,
			historyKey: featureArtifact.key,
			partitions,
			failures,
			chunk: prepareV03MarketChunk({
				market: manifest.market,
				session: manifest.session,
				asOf: manifest.asOf,
				config: manifest.strategy,
				sessions: input.calendar.map(({ date }) => date),
				instruments: input.instruments
					.filter(({ id }) => Object.hasOwn(histories, id))
					.map(({ id, bars }) => ({ instrument_id: id, bars, snapshots: histories[id] }))
			})
		};
		const artifact = await writeArtifact(
			artifacts,
			receiptScope(run.runKey, partIndex),
			receipt
		).catch((cause) => {
			if (cause instanceof PrivateRunArtifactLeaseError) invalidLease();
			throw cause;
		});
		const failed = Object.keys(failures).length > 0;
		const ref = await this.commitPart(run, leaseToken, partIndex, artifact.hash, failed);
		await this.stageReceiptOutcome(run, manifest, ref, receipt);
		if (!failed)
			await this.ranks.stage(run.runKey, partIndex, artifact.hash, receipt.chunk.instruments);
		return { partIndex };
	}

	private async commitPart(
		run: AnalysisRun,
		leaseToken: string,
		partIndex: number,
		artifactHash: string,
		failed: boolean
	) {
		const committed = await this.checkpoints.save(
			run.runKey,
			leaseToken,
			partIndex,
			artifactHash,
			failed
		);
		if ('part' in committed) return committed.part;
		if (committed.status === 'invalid_lease') invalidLease();
		throw new AnalysisRequestError(
			409,
			'part_already_committed',
			'A different result was already recorded for this part'
		);
	}

	private stageReceiptOutcome(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		ref: WatchlistChunkResultRef,
		receipt: StoredWatchlistPart
	) {
		return this.receiptOutcomes.stage(run.runKey, ref, {
			expectedInstrumentIds: partIds(manifest.parts[ref.partIndex]),
			completedInstrumentIds: receipt.chunk.instruments.map(({ id }) => id),
			failures: receipt.failures
		});
	}

	async finalize(
		run: AnalysisRun,
		leaseToken: string,
		result: Record<string, unknown>
	): Promise<ChunkedWatchlistCompletion> {
		assertWatchlistManifestHash(run, result.manifestHash);
		const manifest = await this.manifest(run);
		const refs = await this.completedParts(run, manifest.parts.length);
		if (refs.some(({ failed }) => failed)) return this.partialPublication(run, manifest, refs);
		await this.materializeRanks(run, manifest, refs);
		for (;;) {
			const { parts } = await this.ranks.missingParts(
				run.runKey,
				run.attempts,
				manifest.parts.length,
				'ranked_shards'
			);
			if (!parts.length) return this.compactPublication(run, manifest);
			await this.stageRankedParts(run, leaseToken, manifest, parts);
		}
	}

	async finalizeIncrementally(
		run: AnalysisRun,
		leaseToken: string,
		result: Record<string, unknown>
	): Promise<ChunkedWatchlistCompletion | WatchlistFinalizationProgress> {
		assertWatchlistManifestHash(run, result.manifestHash);
		const manifest = await this.manifest(run);
		const partCount = manifest.parts.length;
		const coverage = await this.checkpoints.coverage(run.runKey, run.attempts, partCount);
		if (!coverage.complete) incompleteParts();
		if (coverage.allSucceeded) {
			const input = await this.ranks.missingParts(
				run.runKey,
				run.attempts,
				partCount,
				'rank_inputs'
			);
			if (input.parts.length) {
				await this.stageRankInputs(run, manifest, input.parts);
				return {
					state: 'finalizing',
					phase: 'rank_inputs',
					manifestHash: run.inputManifestHash,
					partCount,
					completedParts: partCount - input.remaining + input.parts.length
				};
			}
			if (!(await this.ranks.materialize(run.runKey, partCount)))
				throw new Error('Watchlist rank inputs do not cover the completed run');
			const ranked = await this.ranks.missingParts(
				run.runKey,
				run.attempts,
				partCount,
				'ranked_shards'
			);
			if (ranked.parts.length) {
				await this.stageRankedParts(run, leaseToken, manifest, ranked.parts);
				return {
					state: 'finalizing',
					phase: 'ranked_shards',
					manifestHash: run.inputManifestHash,
					partCount,
					completedParts: partCount - ranked.remaining + ranked.parts.length
				};
			}
			return this.compactPublication(run, manifest);
		}
		if (result.partialSummary === true) return this.compactPartialPublication(run, manifest);
		const refs = await this.completedParts(run, partCount);
		return this.partialPublication(run, manifest, refs);
	}

	private async compactPartialPublication(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest
	): Promise<AnalysisCompactPartialBatchResult | WatchlistFinalizationProgress> {
		const { runKey, attempts, inputManifestHash: manifestHash } = run;
		const partCount = manifest.parts.length;
		const { parts, remaining } = await this.receiptOutcomes.missingParts(
			runKey,
			attempts,
			partCount
		);
		if (parts.length) {
			await Promise.all(
				parts.map(async (ref) => {
					const receipt = await this.readReceipt(run, manifest, ref);
					await this.stageReceiptOutcome(run, manifest, ref, receipt);
				})
			);
			return {
				state: 'finalizing',
				phase: 'partial_summary',
				manifestHash,
				partCount,
				completedParts: partCount - remaining + parts.length
			};
		}
		return {
			manifestHash,
			partCount,
			result: { format: 'watchlist-partial-v1', manifestHash, partCount, attempt: attempts }
		};
	}

	private async completedParts(run: AnalysisRun, partCount: number) {
		const refs = await this.checkpoints.list(run.runKey, run.attempts);
		if (refs.length !== partCount || refs.some(({ partIndex }, index) => partIndex !== index))
			incompleteParts();
		return refs;
	}

	private async compactPublication(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest
	): Promise<AnalysisCompactBatchResult> {
		const { runKey, inputManifestHash: manifestHash } = run;
		const partCount = manifest.parts.length;
		const candidateCount = await this.rankings.seal(runKey, partCount);
		if (candidateCount === null) throw new Error('Watchlist ranking index is incomplete');
		await this.publicationIndex.seal(
			run,
			manifest.benchmark.instrument,
			manifest.requestedInstrumentIds.length,
			manifest.exclusions,
			partCount
		);
		return {
			manifestHash,
			partCount,
			candidateCount,
			result: { format: 'watchlist-indexed-v1', manifestHash, partCount }
		};
	}

	private async partialPublication(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		refs: WatchlistChunkResultRef[]
	): Promise<AnalysisBatchResult<ChunkedWatchlistPublication>> {
		const chunks: V03MarketChunk[] = [];
		const instruments: Instrument[] = [];
		const historyParts: ChunkedWatchlistPublication['historyParts'] = [];
		const partitions: PartitionReference[] = [];
		const failures: [string, string][] = [];
		for (let offset = 0; offset < refs.length; offset += concurrentReceiptReads) {
			const group = refs.slice(offset, offset + concurrentReceiptReads);
			const parts = await Promise.all(group.map((ref) => this.readReceipt(run, manifest, ref)));
			for (const part of parts) {
				chunks.push(part.chunk);
				failures.push(...Object.entries(part.failures));
				instruments.push(...part.instruments);
				historyParts.push({ partIndex: part.partIndex, historyKey: part.historyKey });
				partitions.push(...part.partitions);
			}
		}
		const analysis = finalizeV03Market(chunks);
		return {
			completedInstrumentIds: analysis.instruments.map(({ instrument_id }) => instrument_id),
			failures: Object.fromEntries(failures),
			candidateCount: analysis.rankings.length,
			result: {
				analysis,
				instruments,
				benchmark: manifest.benchmark.instrument,
				requestedInstrumentIds: manifest.requestedInstrumentIds,
				exclusions: manifest.exclusions,
				historyParts,
				partitions
			}
		};
	}

	private async materializeRanks(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		refs: WatchlistChunkResultRef[]
	) {
		if (await this.ranks.materialize(run.runKey, refs.length)) return;
		// Older V2 receipts and interrupted indexing are recoverable without recomputing features.
		for (let offset = 0; offset < refs.length; offset += concurrentReceiptReads) {
			const group = refs.slice(offset, offset + concurrentReceiptReads);
			const { results } = await this.db
				.prepare(
					`SELECT part_index,artifact_sha256 FROM watchlist_rank_parts
				 WHERE run_key = ? AND part_index BETWEEN ? AND ?`
				)
				.bind(run.runKey, group[0].partIndex, group.at(-1)!.partIndex)
				.all<{ part_index: number; artifact_sha256: string }>();
			const staged = new Map(
				results.map(({ part_index, artifact_sha256 }) => [part_index, artifact_sha256])
			);
			await this.stageRankInputs(
				run,
				manifest,
				group.filter((ref) => staged.get(ref.partIndex) !== ref.artifactHash)
			);
		}
		if (!(await this.ranks.materialize(run.runKey, refs.length))) {
			throw new Error('Watchlist rank inputs do not cover the completed run');
		}
	}

	private async stageRankInputs(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		refs: WatchlistChunkResultRef[]
	) {
		await Promise.all(
			refs.map(async (ref) => {
				const part = await this.readReceipt(run, manifest, ref);
				await this.ranks.stage(run.runKey, ref.partIndex, ref.artifactHash, part.chunk.instruments);
			})
		);
	}

	private async stageRankedParts(
		run: AnalysisRun,
		leaseToken: string,
		manifest: ChunkedWatchlistManifest,
		refs: WatchlistChunkResultRef[]
	) {
		const { results } = await this.db
			.prepare(
				`SELECT part_index, ranked.receipt_sha256, ranked.artifact_sha256,
					projection.artifact_sha256 AS projection_sha256,
					publication.artifact_sha256 AS publication_sha256,
					events.artifact_sha256 AS events_sha256
				FROM watchlist_ranked_parts AS ranked
				LEFT JOIN watchlist_ranking_parts AS projection USING (run_key, part_index)
				LEFT JOIN watchlist_publication_parts AS publication USING (run_key, part_index)
				LEFT JOIN watchlist_staged_event_parts AS events USING (run_key, part_index)
				WHERE ranked.run_key = ?1 AND part_index IN (SELECT value FROM json_each(?2))`
			)
			.bind(run.runKey, JSON.stringify(refs.map(({ partIndex }) => partIndex)))
			.all<{
				part_index: number;
				receipt_sha256: string;
				artifact_sha256: string;
				projection_sha256: string | null;
				publication_sha256: string | null;
				events_sha256: string | null;
			}>();
		const indexed = new Map(results.map((row) => [row.part_index, row]));
		const missing = refs
			.filter(({ partIndex }) => !indexed.has(partIndex))
			.map(({ partIndex }) => partIndex);
		const ranks = missing.length ? await this.ranks.forParts(run.runKey, missing) : null;
		const artifacts = privateRunArtifactBucket(this.db, this.bucket, run.runKey, leaseToken);
		const parts = await Promise.all(
			refs.map(async (ref) => {
				const cached = indexed.get(ref.partIndex);
				if (cached) {
					if (cached.receipt_sha256 !== ref.artifactHash)
						throw new Error('Ranked watchlist part points to another receipt');
					const stored = await this.readRankedPart(run, manifest, ref, cached.artifact_sha256);
					return { stored, artifactHash: null };
				}
				const map = ranks?.get(ref.partIndex);
				if (!map) throw new Error('Rank values for the watchlist part are unavailable');
				const part = await this.readReceipt(run, manifest, ref);
				const stored: StoredRankedWatchlistPart = {
					version: 1,
					runKey: run.runKey,
					manifestHash: run.inputManifestHash,
					receiptHash: ref.artifactHash,
					partIndex: ref.partIndex,
					instruments: part.instruments,
					historyKey: part.historyKey,
					partitions: part.partitions,
					ranked: finalizeV03RankedChunk(part.chunk, map)
				};
				const { hash } = await writeArtifact(
					artifacts,
					rankedPartScope(run.runKey, ref.partIndex),
					stored
				);
				return { stored, artifactHash: hash };
			})
		);
		const pending = parts.flatMap(({ stored, artifactHash }) =>
			artifactHash
				? [
						{
							partIndex: stored.partIndex,
							receiptHash: stored.receiptHash,
							artifactHash
						}
					]
				: []
		);
		if (pending.length) {
			const input = JSON.stringify(
				pending.map(({ partIndex, receiptHash, artifactHash }) => [
					partIndex,
					receiptHash,
					artifactHash
				])
			);
			const [, saved] = await this.db.batch<{
				part_index: number;
				receipt_sha256: string;
				artifact_sha256: string;
			}>([
				this.db
					.prepare(
						`INSERT INTO watchlist_ranked_parts (run_key, part_index, receipt_sha256, artifact_sha256)
					 SELECT part.run_key,part.part_index,part.artifact_sha256,json_extract(entry.value,'$[2]')
					 FROM json_each(?2) AS entry
					 JOIN watchlist_rank_parts AS part ON part.run_key = ?1
					   AND part.part_index = json_extract(entry.value,'$[0]')
					   AND part.artifact_sha256 = json_extract(entry.value,'$[1]')
					 JOIN watchlist_rank_materializations AS materialized ON materialized.run_key = part.run_key
					 WHERE true ON CONFLICT (run_key,part_index) DO NOTHING`
					)
					.bind(run.runKey, input),
				this.db
					.prepare(
						`SELECT part_index,receipt_sha256,artifact_sha256 FROM watchlist_ranked_parts
					 WHERE run_key = ?1 AND part_index IN (SELECT json_extract(value,'$[0]') FROM json_each(?2))`
					)
					.bind(run.runKey, input)
			]);
			const persisted = new Map(saved.results.map((row) => [row.part_index, row]));
			for (const { partIndex, receiptHash, artifactHash } of pending) {
				const row = persisted.get(partIndex);
				if (row?.receipt_sha256 !== receiptHash || row.artifact_sha256 !== artifactHash) {
					throw new Error('Ranked watchlist part changed before it could be recorded');
				}
			}
		}
		const projections = parts.map(({ stored, artifactHash }) => {
			const prior = indexed.get(stored.partIndex);
			const hash = artifactHash ?? prior!.artifact_sha256;
			return { stored, hash, prior };
		});
		const missingRankings = projections
			.filter(({ hash, prior }) => hash !== prior?.projection_sha256)
			.map(({ stored, hash }) => ({
				partIndex: stored.partIndex,
				artifactHash: hash,
				instruments: stored.instruments,
				candidates: stored.ranked.candidates
			}));
		if (missingRankings.length) await this.rankings.stage(run.runKey, missingRankings);
		const missingPublication = projections
			.filter(({ hash, prior }) => hash !== prior?.publication_sha256)
			.map(({ stored, hash }) => ({
				partIndex: stored.partIndex,
				artifactHash: hash,
				researchIds: this.researchCandidates(run, stored)
			}));
		if (missingPublication.length)
			await this.publicationIndex.stageParts(run.runKey, missingPublication);
		const missingEvents = projections
			.filter(({ hash, prior }) => hash !== prior?.events_sha256)
			.map(({ stored, hash }) => ({
				partIndex: stored.partIndex,
				artifactHash: hash,
				events: stored.ranked.events
			}));
		if (missingEvents.length) await this.publicationEvents.stage(run.runKey, missingEvents);
	}

	private researchCandidates(run: AnalysisRun, part: StoredRankedWatchlistPart) {
		// Determine structural eligibility before publication. The reader checks the real
		// publication time, and review revalidates the evidence with its actual global rank.
		const prospective: AnalysisRun = { ...run, status: 'complete', publishedAt: run.inputCutoffAt };
		const { market, session, config } = part.ranked.context;
		return part.ranked.candidates
			.filter((candidate) => {
				const id = candidate.instrument_id;
				return (
					buildPrivateResearchEvidenceInput(
						prospective,
						{ market, session, strategyVersion: config.version },
						{
							instrument: part.instruments.find((instrument) => instrument.id === id) ?? null,
							row:
								part.ranked.instruments.find(({ instrument_id }) => instrument_id === id) ?? null,
							ranking: { ...candidate, rank: 1 },
							events: part.ranked.events
						},
						id
					) !== null
				);
			})
			.map(({ instrument_id }) => instrument_id);
	}

	private async readRankedPart(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		ref: WatchlistChunkResultRef,
		artifactHash: string
	) {
		const { partIndex, artifactHash: receiptHash } = ref;
		const stored = await readArtifact<StoredRankedWatchlistPart>(
			this.bucket,
			`${ANALYSIS_PREFIX}${rankedPartScope(run.runKey, partIndex)}/${artifactHash}.json.gz`
		);
		const expected = JSON.stringify(partIds(manifest.parts[partIndex]));
		if (
			stored.version !== 1 ||
			stored.runKey !== run.runKey ||
			stored.manifestHash !== run.inputManifestHash ||
			stored.receiptHash !== receiptHash ||
			stored.partIndex !== partIndex ||
			JSON.stringify(stored.instruments.map(({ id }) => id)) !== expected ||
			JSON.stringify(stored.ranked.instruments.map(({ instrument_id }) => instrument_id)) !==
				expected ||
			stored.ranked.context.market !== manifest.market ||
			stored.ranked.context.session !== manifest.session ||
			stored.ranked.context.asOf !== manifest.asOf ||
			stored.ranked.context.config.version !== manifest.strategy.version
		)
			throw new Error('Stored ranked watchlist part does not match its run');
		return stored;
	}

	private async readReceipt(
		run: AnalysisRun,
		manifest: ChunkedWatchlistManifest,
		{ partIndex, artifactHash, failed }: WatchlistChunkResultRef
	) {
		const key = `${ANALYSIS_PREFIX}${receiptScope(run.runKey, partIndex)}/${artifactHash}.json.gz`;
		const part = await readArtifact<StoredWatchlistPart>(this.bucket, key);
		const expected = JSON.stringify(partIds(manifest.parts[partIndex]));
		const resolved = [
			...part.chunk.instruments.map(({ id }) => id),
			...Object.keys(part.failures)
		].sort();
		if (
			part.version !== 1 ||
			part.runKey !== run.runKey ||
			part.manifestHash !== run.inputManifestHash ||
			part.partIndex !== partIndex ||
			JSON.stringify(resolved) !== expected ||
			JSON.stringify(part.instruments.map(({ id }) => id)) !== expected ||
			failed !== Object.keys(part.failures).length > 0
		)
			throw new Error('Stored watchlist part does not match its run');
		return part;
	}
}
