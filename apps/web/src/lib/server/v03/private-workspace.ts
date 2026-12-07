import type { Instrument, Market } from '@trendivis/contracts';
import { analyzeV03Market, V03_ANALYSIS_CONFIG, type V03MarketAnalysis } from '@trendivis/core';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import { MarketImportStore } from '../market-import-store.ts';
import { MarketSplitStore } from '../market-split-store.ts';
import { ANALYSIS_PREFIX, readArtifact, writeArtifact, type AnalysisBucket } from './artifacts.ts';
import { AnalysisBatchStore, type AnalysisRun } from './batch.ts';
import { PrivateRunArtifactLeaseError } from './private-run-artifacts.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import {
	buildPrivateAnalysisManifest,
	supportsPrivateAnalysis,
	type PrivateAnalysisManifest
} from './private-input.ts';
import {
	acceptPrivateFeatures,
	AnalysisRequestError,
	persistPartitions,
	type PartitionReference
} from './workspace.ts';

const manifestScope = 'private/raw';

export interface PrivateAnalysisPublication {
	instrument: Instrument;
	benchmark?: Instrument;
	analysis: V03MarketAnalysis;
	historyKey: string;
	partitions: PartitionReference[];
}

export interface PrivateWorkerInput {
	market: Market;
	session: string;
	asOf: string;
	wire: MarketAnalysisInput;
}

export type PrivateComputedAnalysis = Pick<
	PrivateAnalysisPublication,
	'analysis' | 'historyKey' | 'partitions'
>;

export async function privateWorkerInput<TResult>(
	batch: AnalysisBatchStore<TResult>,
	runKey: string,
	leaseToken: string,
	load: (run: AnalysisRun) => Promise<PrivateWorkerInput>
) {
	const lease = await batch.getActiveLease(runKey, leaseToken);
	if (!lease)
		throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
	const manifest = await load(lease.run);
	return { manifestHash: lease.run.inputManifestHash, input: manifest.wire };
}

export async function finishPrivateAnalysis<TManifest extends PrivateWorkerInput, TResult>({
	batch,
	bucket,
	scope,
	runKey,
	leaseToken,
	result,
	load,
	instruments,
	publication
}: {
	batch: AnalysisBatchStore<TResult>;
	bucket: AnalysisBucket;
	scope: 'private' | 'watchlist';
	runKey: string;
	leaseToken: string;
	result: Record<string, unknown>;
	load: (run: AnalysisRun) => Promise<TManifest>;
	instruments: (manifest: TManifest) => Instrument[];
	publication: (manifest: TManifest, computed: PrivateComputedAnalysis) => TResult;
}) {
	const replay = await batch.getCompletedAttempt(runKey, leaseToken);
	if (replay?.status === 'complete' || replay?.status === 'partial') return replay;
	const lease = await batch.getActiveLease(runKey, leaseToken);
	if (!lease)
		throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
	const { run } = lease;
	if (result.manifestHash !== run.inputManifestHash) {
		throw new AnalysisRequestError(
			422,
			'invalid_manifest',
			'Worker result belongs to a different analysis input'
		);
	}
	const manifest = await load(run);
	const { market, session, asOf, wire } = manifest;
	const { histories, failures } = acceptPrivateFeatures(
		instruments(manifest),
		wire,
		result.snapshots,
		result.failures
	);
	const partitions = await persistPartitions(bucket, run, histories, result.partitions, scope);
	const prefix = scope === 'watchlist' ? 'private/watchlist' : 'private';
	const featureArtifact = await writeArtifact(
		batch.artifactBucket(bucket, runKey, leaseToken),
		`${prefix}/features/${run.runKey}`,
		histories
	).catch((cause) => {
		if (cause instanceof PrivateRunArtifactLeaseError) return null;
		throw cause;
	});
	if (!featureArtifact) {
		const completed = await batch.getCompletedAttempt(runKey, leaseToken);
		if (completed?.status === 'complete' || completed?.status === 'partial') return completed;
		throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
	}
	const analysis = analyzeV03Market({
		market,
		session,
		asOf,
		sessions: wire.calendar.map(({ date }) => date),
		instruments: wire.instruments
			.filter(({ id }) => Object.hasOwn(histories, id))
			.map(({ id, bars }) => ({ instrument_id: id, bars, snapshots: histories[id] }))
	});
	const finished = await batch.finish(runKey, leaseToken, {
		completedInstrumentIds: Object.keys(histories),
		failures,
		candidateCount: analysis.rankings.length,
		result: publication(manifest, { analysis, historyKey: featureArtifact.key, partitions })
	});
	if (!finished || (finished.status !== 'complete' && finished.status !== 'partial')) {
		throw new AnalysisRequestError(
			409,
			'invalid_lease',
			'Analysis lease expired before publishing'
		);
	}
	return finished;
}

export class PrivateAnalysisWorkspace {
	readonly batch: AnalysisBatchStore<PrivateAnalysisPublication>;
	private readonly market: MarketImportStore;
	private readonly splits: MarketSplitStore;
	private readonly bucket: AnalysisBucket;

	constructor(db: D1Database, bucket: AnalysisBucket) {
		this.bucket = bucket;
		this.batch = new AnalysisBatchStore(db, bucket, { source: 'private', leaseMs: 120_000 });
		this.market = new MarketImportStore(db, bucket);
		this.splits = new MarketSplitStore(db);
	}

	async enqueue(instrumentId: string, session: string, asOf: string, benchmarkId?: string) {
		const manifest = await buildPrivateAnalysisManifest(
			this.market,
			instrumentId,
			session,
			asOf,
			benchmarkId,
			this.splits
		);
		const artifact = await writeArtifact(this.bucket, manifestScope, manifest);
		return this.batch.enqueue({
			market: manifest.market,
			sessionDate: manifest.session,
			inputManifestHash: artifact.hash,
			inputCutoffAt: manifest.asOf,
			manifestKey: artifact.key,
			eligibleInstrumentIds: [manifest.instrument.id],
			featureVersion: OFFLINE_FEATURE_VERSION,
			strategyVersion: V03_ANALYSIS_CONFIG.version
		});
	}

	private async manifest(run: AnalysisRun): Promise<PrivateAnalysisManifest> {
		const key = `${ANALYSIS_PREFIX}${manifestScope}/${run.inputManifestHash}.json.gz`;
		if (run.manifestKey !== key) throw new Error('Missing private analysis manifest');
		const manifest = await readArtifact<PrivateAnalysisManifest>(this.bucket, key);
		if (
			!(
				(manifest.market === 'JP' && manifest.version === 1) ||
				(manifest.market === 'US' && manifest.version === 2 && manifest.splitEvidence)
			) ||
			manifest.market !== run.market ||
			manifest.instrument.market !== run.market ||
			!supportsPrivateAnalysis(manifest.instrument) ||
			manifest.session !== run.sessionDate ||
			Date.parse(manifest.asOf) !== Date.parse(run.inputCutoffAt) ||
			manifest.asOf !== manifest.wire.as_of ||
			run.eligibleInstrumentIds.length !== 1 ||
			manifest.instrument.id !== run.eligibleInstrumentIds[0] ||
			manifest.wire.instruments.length !== 1 ||
			manifest.wire.instruments[0].id !== manifest.instrument.id
		) {
			throw new Error('Private analysis manifest does not match its run');
		}
		return manifest;
	}

	inputForLease(runKey: string, leaseToken: string) {
		return privateWorkerInput(this.batch, runKey, leaseToken, (run) => this.manifest(run));
	}

	complete(runKey: string, leaseToken: string, result: Record<string, unknown>) {
		return finishPrivateAnalysis({
			batch: this.batch,
			bucket: this.bucket,
			scope: 'private',
			runKey,
			leaseToken,
			result,
			load: (run) => this.manifest(run),
			instruments: ({ instrument }) => [instrument],
			publication: ({ instrument, benchmark }, computed) => ({ instrument, benchmark, ...computed })
		});
	}
}
