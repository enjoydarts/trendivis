import type { Instrument } from '@trendivis/contracts';
import { analyzeV03Market, V03_ANALYSIS_CONFIG, type V03MarketAnalysis } from '@trendivis/core';
import { MarketImportStore } from '../market-import-store.ts';
import { ANALYSIS_PREFIX, readArtifact, writeArtifact, type AnalysisBucket } from './artifacts.ts';
import { AnalysisBatchStore, type AnalysisRun } from './batch.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import { buildPrivateAnalysisManifest, type PrivateAnalysisManifest } from './private-input.ts';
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

export class PrivateAnalysisWorkspace {
	readonly batch: AnalysisBatchStore<PrivateAnalysisPublication>;
	private readonly market: MarketImportStore;
	private readonly bucket: AnalysisBucket;

	constructor(db: D1Database, bucket: AnalysisBucket) {
		this.bucket = bucket;
		this.batch = new AnalysisBatchStore(db, bucket, { source: 'private', leaseMs: 120_000 });
		this.market = new MarketImportStore(db, bucket);
	}

	async enqueue(instrumentId: string, session: string, asOf: string, benchmarkId?: string) {
		const manifest = await buildPrivateAnalysisManifest(
			this.market,
			instrumentId,
			session,
			asOf,
			benchmarkId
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
			manifest.version !== 1 ||
			manifest.market !== run.market ||
			manifest.session !== run.sessionDate ||
			Date.parse(manifest.asOf) !== Date.parse(run.inputCutoffAt) ||
			manifest.asOf !== manifest.wire.as_of ||
			run.eligibleInstrumentIds.length !== 1 ||
			manifest.instrument.id !== run.eligibleInstrumentIds[0]
		) {
			throw new Error('Private analysis manifest does not match its run');
		}
		return manifest;
	}

	async inputForLease(runKey: string, leaseToken: string) {
		const lease = await this.batch.getActiveLease(runKey, leaseToken);
		if (!lease)
			throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
		const manifest = await this.manifest(lease.run);
		return { manifestHash: lease.run.inputManifestHash, input: manifest.wire };
	}

	async complete(runKey: string, leaseToken: string, result: Record<string, unknown>) {
		const replay = await this.batch.getCompletedAttempt(runKey, leaseToken);
		if (replay?.status === 'complete' || replay?.status === 'partial') return replay;
		const lease = await this.batch.getActiveLease(runKey, leaseToken);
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
		const { instrument, benchmark, market, session, asOf, wire } = await this.manifest(run);
		const { histories, failures } = acceptPrivateFeatures(
			instrument,
			wire,
			result.snapshots,
			result.failures
		);
		const partitions = await persistPartitions(
			this.bucket,
			run,
			histories,
			result.partitions,
			'private'
		);
		const featureArtifact = await writeArtifact(
			this.bucket,
			`private/features/${run.runKey}`,
			histories
		);
		const analysis = analyzeV03Market({
			market,
			session,
			asOf,
			sessions: wire.calendar.map(({ date }) => date),
			instruments: wire.instruments
				.filter(({ id }) => Object.hasOwn(histories, id))
				.map(({ id, bars }) => ({ instrument_id: id, bars, snapshots: histories[id] }))
		});
		const finished = await this.batch.finish(runKey, leaseToken, {
			completedInstrumentIds: Object.keys(histories),
			failures,
			candidateCount: analysis.rankings.length,
			result: { instrument, benchmark, analysis, historyKey: featureArtifact.key, partitions }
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
}
