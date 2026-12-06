import type { Instrument } from '@trendivis/contracts';
import {
	finalizeV03Market,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG,
	type V03AnalysisConfig,
	type V03MarketAnalysis,
	type V03MarketChunk
} from '@trendivis/core';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import { ANALYSIS_PREFIX, readArtifact, writeArtifact, type AnalysisBucket } from './artifacts.ts';
import type { AnalysisBatchResult, AnalysisRun } from './batch.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import { WatchlistChunkResultStore } from './watchlist-chunk-results.ts';
import type {
	PrivateWatchlistPreparationStore,
	WatchlistChunkPlan,
	WatchlistInputRef
} from './watchlist-preparation.ts';
import {
	acceptPrivateFeatures,
	AnalysisRequestError,
	persistPartitions,
	type PartitionReference
} from './workspace.ts';

const inputsPerPart = 5;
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

function assertManifestHash(run: AnalysisRun, supplied: unknown) {
	if (run.inputManifestHash !== supplied) {
		throw new AnalysisRequestError(
			422,
			'invalid_manifest',
			'Worker result belongs to a different analysis input'
		);
	}
}

export class WatchlistChunkAnalysis {
	private readonly checkpoints: WatchlistChunkResultStore;
	private readonly bucket: AnalysisBucket;
	private readonly preparation: PrivateWatchlistPreparationStore;

	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		preparation: PrivateWatchlistPreparationStore
	) {
		this.checkpoints = new WatchlistChunkResultStore(db);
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
		const completed = new Set(
			(await this.checkpoints.list(run.runKey, run.attempts)).map(({ partIndex }) => partIndex)
		);
		const index = manifest.parts.findIndex((_, partIndex) => !completed.has(partIndex));
		return {
			protocol: 2 as const,
			manifestHash: run.inputManifestHash,
			partCount: manifest.parts.length,
			part: index >= 0 ? { index, input: (await this.partInput(manifest, index)).input } : null
		};
	}

	async submit(run: AnalysisRun, leaseToken: string, result: Record<string, unknown>) {
		assertManifestHash(run, result.manifestHash);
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
			await this.commitPart(run, leaseToken, partIndex, prior.artifactHash, prior.failed);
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
		const featureArtifact = await writeArtifact(
			this.bucket,
			`private/watchlist/features/${run.runKey}/${partIndex}`,
			histories
		);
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
		const artifact = await writeArtifact(this.bucket, receiptScope(run.runKey, partIndex), receipt);
		await this.commitPart(
			run,
			leaseToken,
			partIndex,
			artifact.hash,
			Object.keys(failures).length > 0
		);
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
		if (committed.status === 'invalid_lease') invalidLease();
		if (committed.status === 'conflict')
			throw new AnalysisRequestError(
				409,
				'part_already_committed',
				'A different result was already recorded for this part'
			);
	}

	async finalize(
		run: AnalysisRun,
		result: Record<string, unknown>
	): Promise<AnalysisBatchResult<ChunkedWatchlistPublication>> {
		assertManifestHash(run, result.manifestHash);
		const manifest = await this.manifest(run);
		const refs = await this.checkpoints.list(run.runKey, run.attempts);
		if (
			refs.length !== manifest.parts.length ||
			refs.some(({ partIndex }, index) => partIndex !== index)
		) {
			throw new AnalysisRequestError(
				409,
				'watchlist_parts_incomplete',
				'Finish every watchlist part before publishing'
			);
		}
		const parts = await Promise.all(
			refs.map(async ({ partIndex, artifactHash, failed }) => {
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
				) {
					throw new Error('Stored watchlist part does not match its run');
				}
				return part;
			})
		);
		const analysis = finalizeV03Market(parts.map(({ chunk }) => chunk));
		return {
			completedInstrumentIds: analysis.instruments.map(({ instrument_id }) => instrument_id),
			failures: Object.fromEntries(parts.flatMap(({ failures }) => Object.entries(failures))),
			candidateCount: analysis.rankings.length,
			result: {
				analysis,
				instruments: parts.flatMap(({ instruments }) => instruments),
				benchmark: manifest.benchmark.instrument,
				requestedInstrumentIds: manifest.requestedInstrumentIds,
				exclusions: manifest.exclusions,
				historyParts: parts.map(({ partIndex, historyKey }) => ({ partIndex, historyKey })),
				partitions: parts.flatMap(({ partitions }) => partitions)
			}
		};
	}
}
