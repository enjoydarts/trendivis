import type { Instrument } from '@trendivis/contracts';
import { V03_ANALYSIS_CONFIG } from '@trendivis/core';
import { ANALYSIS_PREFIX, readArtifact, writeArtifact, type AnalysisBucket } from './artifacts.ts';
import {
	AnalysisBatchStore,
	AnalysisSnapshotIntegrityError,
	type AnalysisRun,
	type WatchlistCompactPublicationDescriptor,
	type WatchlistCompactPartialDescriptor
} from './batch.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import { PrivateRunArtifactLeaseError } from './private-run-artifacts.ts';
import {
	finishPrivateAnalysis,
	type PrivateComputedAnalysis,
	type PrivateWorkerInput
} from './private-workspace.ts';
import {
	assertWatchlistManifestHash,
	chunkedManifestKey,
	chunkedWatchlistManifestScope,
	WatchlistChunkAnalysis,
	type ChunkedWatchlistManifest,
	type ChunkedWatchlistPublication
} from './watchlist-chunk-analysis.ts';
import {
	PrivateWatchlistPreparationStore,
	type PreparedWatchlist
} from './watchlist-preparation.ts';
import {
	WatchlistRankingIndex,
	type WatchlistRankingDirection
} from './watchlist-ranking-index.ts';
import { AnalysisRequestError } from './workspace.ts';

const manifestScope = 'private/watchlist/raw';

interface SingleWatchlistPublication extends PrivateComputedAnalysis {
	instruments: Instrument[];
	benchmark: Instrument;
	requestedInstrumentIds: string[];
	exclusions: PreparedWatchlist['exclusions'];
}

export type WatchlistAnalysisPublication = SingleWatchlistPublication | ChunkedWatchlistPublication;
export type WatchlistStoredPublication =
	| WatchlistAnalysisPublication
	| WatchlistCompactPublicationDescriptor
	| WatchlistCompactPartialDescriptor;

interface WatchlistManifest extends PrivateWorkerInput {
	version: 1;
	instruments: Instrument[];
	benchmark: Instrument;
	requestedInstrumentIds: string[];
	exclusions: PreparedWatchlist['exclusions'];
}

function manifestFrom(prepared: PreparedWatchlist): WatchlistManifest {
	const { stocks, benchmark, session, instrumentIds, exclusions } = prepared;
	if (!stocks.length) {
		throw new AnalysisRequestError(
			409,
			'watchlist_no_eligible_inputs',
			'No watchlist stocks have confirmed history for this date'
		);
	}
	const { calendar, benchmark_bars } = benchmark.input;
	const instruments = stocks.map(({ instrument }) => instrument);
	const series = stocks.flatMap(({ wire }) => wire.instruments);
	const resolvedIds = [
		...instruments.map(({ id }) => id),
		...exclusions.map(({ instrumentId }) => instrumentId)
	].sort();
	const observedAt = Math.max(
		Date.parse(benchmark.input.as_of),
		...stocks.map(({ asOf }) => Date.parse(asOf))
	);
	if (
		!benchmark_bars ||
		benchmark_bars.length !== calendar.length ||
		calendar.at(-1)?.date !== session ||
		observedAt > Date.parse(prepared.asOf) ||
		JSON.stringify(resolvedIds) !== JSON.stringify(instrumentIds) ||
		series.length !== instruments.length ||
		series.some(({ id }, index) => id !== instruments[index].id) ||
		stocks.some(
			(stock) =>
				stock.session !== session ||
				JSON.stringify(stock.wire.calendar) !== JSON.stringify(calendar)
		)
	) {
		throw new Error('Watchlist inputs do not share a confirmed session calendar and cutoff');
	}
	const asOf = new Date(observedAt).toISOString();
	return {
		version: 1,
		market: 'JP',
		session,
		asOf,
		wire: { as_of: asOf, calendar, instruments: series, benchmark_bars },
		instruments,
		benchmark: benchmark.instrument,
		requestedInstrumentIds: instrumentIds,
		exclusions
	};
}

export class WatchlistAnalysisWorkspace {
	readonly batch: AnalysisBatchStore<WatchlistStoredPublication>;
	readonly preparation: PrivateWatchlistPreparationStore;
	private readonly bucket: AnalysisBucket;
	private readonly chunks: WatchlistChunkAnalysis;
	private readonly rankingIndex: WatchlistRankingIndex;

	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		{ maxInstruments }: { maxInstruments?: number } = {}
	) {
		this.bucket = bucket;
		this.batch = new AnalysisBatchStore(db, bucket, {
			source: 'private',
			scope: 'watchlist',
			leaseMs: 120_000,
			publicationEvents: (result) => ('analysis' in result ? result.analysis.events : [])
		});
		this.preparation = new PrivateWatchlistPreparationStore(db, bucket, { maxInstruments });
		this.chunks = new WatchlistChunkAnalysis(db, bucket, this.preparation);
		this.rankingIndex = new WatchlistRankingIndex(db);
	}

	async queue(preparationId: string) {
		const attachment = await this.preparation.getAttachedRunKey(preparationId);
		if (attachment) {
			const run = await this.batch.getRun(attachment);
			if (run) return run;
			throw new Error('Attached watchlist analysis run is unavailable');
		}
		const plan = await this.preparation.readChunkPlan(preparationId);
		let manifest: WatchlistManifest | ChunkedWatchlistManifest;
		if (plan) {
			manifest = await this.chunks.manifestFrom(plan);
		} else {
			const prepared = await this.preparation.readPrepared(preparationId);
			if (!prepared) {
				throw new AnalysisRequestError(
					409,
					'watchlist_preparation_incomplete',
					'Finish preparing the watchlist first'
				);
			}
			manifest = manifestFrom(prepared);
		}
		const scope = manifest.version === 2 ? chunkedWatchlistManifestScope : manifestScope;
		const artifact = await writeArtifact(this.bucket, scope, manifest);
		const run = await this.batch.enqueue({
			market: manifest.market,
			sessionDate: manifest.session,
			inputManifestHash: artifact.hash,
			inputCutoffAt: manifest.asOf,
			manifestKey: artifact.key,
			eligibleInstrumentIds:
				manifest.version === 2
					? manifest.parts.flat().map(({ instrumentId }) => instrumentId)
					: manifest.instruments.map(({ id }) => id),
			featureVersion: OFFLINE_FEATURE_VERSION,
			strategyVersion:
				manifest.version === 2 ? manifest.strategy.version : V03_ANALYSIS_CONFIG.version
		});
		await this.preparation.attachRun(preparationId, run.runKey);
		return run;
	}

	async rankingPage({
		session,
		runKey,
		direction,
		after,
		limit
	}: {
		session?: string;
		runKey?: string;
		direction: WatchlistRankingDirection | null;
		after: number;
		limit: number;
	}) {
		const published = await this.batch.getPublishedReference('JP', session, runKey);
		if (!published) {
			if (runKey)
				throw new AnalysisRequestError(
					400,
					'invalid_cursor',
					'Cursor belongs to a different ranking'
				);
			return { items: [], nextRank: null, meta: null };
		}
		const { run, stale, publishedAt } = published;
		let items = await this.rankingIndex.page(run.runKey, direction, after, limit + 1);
		if (!items) {
			const snapshot = await this.batch.getResult(run.runKey);
			if (!snapshot || 'format' in snapshot.result)
				throw new AnalysisSnapshotIntegrityError('Published watchlist snapshot is missing');
			const instruments = new Map(snapshot.result.instruments.map((row) => [row.id, row]));
			items = snapshot.result.analysis.rankings
				.filter((row) => row.rank > after && (!direction || row.direction === direction))
				.slice(0, limit + 1)
				.map((ranking) => {
					const instrument = instruments.get(ranking.instrument_id);
					if (!instrument)
						throw new AnalysisSnapshotIntegrityError('Ranking instrument is missing');
					return { instrument, ranking };
				});
		}
		const nextRank = items.length > limit ? items[limit - 1].ranking.rank : null;
		return {
			items: items.slice(0, limit),
			nextRank,
			meta: {
				runKey: run.runKey,
				market: run.market,
				session: run.sessionDate,
				asOf: run.inputCutoffAt,
				dataRevision: run.inputManifestHash,
				featureVersion: run.featureVersion,
				strategyVersion: run.strategyVersion,
				eligibleCount: run.eligibleCount,
				candidateCount: run.candidateCount,
				publishedAt,
				stale
			}
		};
	}

	private async manifest(run: AnalysisRun): Promise<WatchlistManifest> {
		const key = `${ANALYSIS_PREFIX}${manifestScope}/${run.inputManifestHash}.json.gz`;
		if (run.manifestKey !== key) throw new Error('Missing private watchlist manifest');
		const manifest = await readArtifact<WatchlistManifest>(this.bucket, key);
		if (
			manifest.version !== 1 ||
			manifest.market !== run.market ||
			manifest.session !== run.sessionDate ||
			Date.parse(manifest.asOf) !== Date.parse(run.inputCutoffAt) ||
			manifest.asOf !== manifest.wire.as_of ||
			JSON.stringify(manifest.instruments.map(({ id }) => id)) !==
				JSON.stringify(run.eligibleInstrumentIds)
		) {
			throw new Error('Watchlist manifest does not match its run');
		}
		return manifest;
	}

	private async activeRun(runKey: string, leaseToken: string) {
		const lease = await this.batch.getActiveLease(runKey, leaseToken);
		if (!lease)
			throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
		return lease.run;
	}

	async inputForLease(runKey: string, leaseToken: string) {
		const run = await this.activeRun(runKey, leaseToken);
		if (run.manifestKey === chunkedManifestKey(run)) return this.chunks.input(run);
		const manifest = await this.manifest(run);
		return { manifestHash: run.inputManifestHash, input: manifest.wire };
	}

	async submitPart(runKey: string, leaseToken: string, result: Record<string, unknown>) {
		const run = await this.activeRun(runKey, leaseToken);
		return this.chunks.submit(run, leaseToken, result);
	}

	async complete(runKey: string, leaseToken: string, result: Record<string, unknown>) {
		const run = await this.batch.getRun(runKey);
		if (run && run.manifestKey === chunkedManifestKey(run)) {
			const incremental = result.finalization === 'incremental';
			const lease = await this.batch.getActiveLease(runKey, leaseToken);
			if (lease) {
				const output = await (
					incremental
						? this.chunks.finalizeIncrementally(lease.run, leaseToken, result)
						: this.chunks.finalize(lease.run, leaseToken, result)
				).catch((cause) => {
					if (cause instanceof PrivateRunArtifactLeaseError) return null;
					throw cause;
				});
				if (output && 'state' in output) {
					if (await this.batch.getActiveLease(runKey, leaseToken)) return output;
				} else if (output) {
					let finished: AnalysisRun | null;
					if (!('manifestHash' in output)) {
						finished = await this.batch.finish(runKey, leaseToken, output);
					} else if ('candidateCount' in output) {
						finished = await this.batch.finishCompact(runKey, leaseToken, output);
					} else {
						finished = await this.batch.finishCompactPartial(runKey, leaseToken, output);
					}
					if (finished?.status === 'complete' || finished?.status === 'partial') return finished;
				}
			}
			// A concurrent request can finish with this token before or during the lease lookup.
			const replay = await this.batch.getCompletedAttempt(runKey, leaseToken);
			if (replay?.status === 'complete' || replay?.status === 'partial') {
				if (incremental) assertWatchlistManifestHash(replay, result.manifestHash);
				return replay;
			}
			throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
		}
		return finishPrivateAnalysis({
			batch: this.batch,
			bucket: this.bucket,
			scope: 'watchlist',
			runKey,
			leaseToken,
			result,
			load: (run) => this.manifest(run),
			instruments: ({ instruments }) => instruments,
			publication: ({ instruments, benchmark, requestedInstrumentIds, exclusions }, computed) => ({
				instruments,
				benchmark,
				requestedInstrumentIds,
				exclusions,
				...computed
			})
		});
	}
}
