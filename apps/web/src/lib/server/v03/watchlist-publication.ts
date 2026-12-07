import type { Instrument, SignalEvent } from '@trendivis/contracts';
import type { V03InstrumentAnalysis, V03RankedCandidate } from '@trendivis/core';
import {
	ANALYSIS_PREFIX,
	AnalysisArtifactIntegrityError,
	readBufferedArtifact
} from './artifacts.ts';
import {
	AnalysisBatchStore,
	AnalysisSnapshotIntegrityError,
	type AnalysisRun,
	type AnalysisSnapshotBucket
} from './batch.ts';
import { selectPrivateResearchCandidates, utcInstant } from './private-research-report.ts';
import { rankedPartScope, type StoredRankedWatchlistPart } from './watchlist-chunk-analysis.ts';
import type { WatchlistPreparationExclusion } from './watchlist-preparation.ts';
import {
	publicationExclusionsPageSize,
	WatchlistPublicationIndex,
	type WatchlistPublicationHeader
} from './watchlist-publication-index.ts';
import {
	WatchlistRankingIndex,
	type WatchlistRankingDirection,
	type WatchlistRankingEntry
} from './watchlist-ranking-index.ts';
import type { WatchlistStoredPublication } from './watchlist-workspace.ts';

interface RankingsQuery {
	direction: WatchlistRankingDirection | null;
	after?: number;
	before?: number;
	limit: number;
}

type ReadRankings = (
	direction: WatchlistRankingDirection | null,
	position: number,
	limit: number,
	backwards: boolean
) => Promise<WatchlistRankingEntry[]>;

interface RankingPage {
	items: WatchlistRankingEntry[];
	previousBefore: number | null;
	nextAfter: number | null;
}

interface ExclusionsPage {
	items: WatchlistPreparationExclusion[];
	nextAfter: number | null;
}

export interface WatchlistPublicationEvidence {
	instrument: Instrument | null;
	row: V03InstrumentAnalysis | null;
	ranking: V03RankedCandidate | null;
	events: SignalEvent[];
}

export interface WatchlistPublicationView {
	run: AnalysisRun;
	publishedAt: string;
	stale: boolean;
	header: WatchlistPublicationHeader;
	rankings(query: RankingsQuery): Promise<RankingPage>;
	exclusions(query: { after?: number }): Promise<ExclusionsPage>;
	evidence(instrumentId: string): Promise<WatchlistPublicationEvidence>;
}

async function rankingPage(
	read: ReadRankings,
	{ direction, after, before, limit }: RankingsQuery
): Promise<RankingPage> {
	if (
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > 100 ||
		(after !== undefined && before !== undefined) ||
		!Number.isSafeInteger(after ?? before ?? 0) ||
		(after ?? before ?? 0) < 0
	)
		throw new RangeError('Invalid watchlist ranking page');
	const backwards = before !== undefined;
	const rows = await read(direction, before ?? after ?? 0, limit + 1, backwards);
	const items = rows.slice(0, limit);
	if (backwards) items.reverse();
	const first = items[0]?.ranking.rank;
	const last = items.at(-1)?.ranking.rank;
	if (first === undefined || last === undefined)
		return { items, previousBefore: null, nextAfter: null };
	const hasExtra = rows.length > limit;
	if (backwards) {
		const next = await read(direction, last, 1, false);
		return { items, previousBefore: hasExtra ? first : null, nextAfter: next.length ? last : null };
	}
	const previous = after ? await read(direction, first, 1, true) : [];
	return {
		items,
		previousBefore: previous.length ? first : null,
		nextAfter: hasExtra ? last : null
	};
}

function exclusionOffset(after = 0) {
	if (!Number.isSafeInteger(after) || after < 0)
		throw new RangeError('Invalid watchlist exclusion page');
	return after;
}

export class WatchlistPublicationReader {
	private readonly batch: AnalysisBatchStore<WatchlistStoredPublication>;
	private readonly metadata: WatchlistPublicationIndex;
	private readonly rankingIndex: WatchlistRankingIndex;
	private readonly bucket: AnalysisSnapshotBucket;

	constructor(db: D1Database, bucket: AnalysisSnapshotBucket) {
		this.batch = new AnalysisBatchStore(db, bucket, { source: 'private', scope: 'watchlist' });
		this.metadata = new WatchlistPublicationIndex(db);
		this.rankingIndex = new WatchlistRankingIndex(db);
		this.bucket = bucket;
	}

	async open({
		runKey,
		session
	}: { runKey?: string; session?: string } = {}): Promise<WatchlistPublicationView | null> {
		const reference = await this.batch.getPublishedReference('JP', session, runKey);
		if (!reference) return null;
		const { run, publishedAt } = reference;
		const metadata = await this.metadata.header(run.runKey);
		if (!metadata) return this.legacyView(reference);
		const benchmark = JSON.parse(metadata.benchmark_json) as Instrument;
		const researchIds = JSON.parse(metadata.research_ids_json) as string[];
		const published = utcInstant(publishedAt);
		const cutoff = utcInstant(run.inputCutoffAt);
		if (
			run.status !== 'complete' ||
			!published ||
			!cutoff ||
			metadata.manifest_sha256 !== run.inputManifestHash ||
			metadata.included_count !== run.eligibleCount ||
			benchmark?.market !== 'JP' ||
			!Array.isArray(researchIds) ||
			researchIds.some((id) => typeof id !== 'string') ||
			new Set(researchIds).size !== researchIds.length
		)
			throw new AnalysisSnapshotIntegrityError('Invalid watchlist publication header');
		return {
			...reference,
			header: {
				market: 'JP',
				session: run.sessionDate,
				strategyVersion: run.strategyVersion,
				benchmark,
				requested: metadata.requested_count,
				included: metadata.included_count,
				excludedCount: metadata.excluded_count,
				researchCandidateIds: published >= cutoff ? researchIds : []
			},
			rankings: (query) =>
				rankingPage(async (direction, position, limit, backwards) => {
					const rows = await this.rankingIndex.page(
						run.runKey,
						direction,
						position,
						limit,
						backwards
					);
					if (!rows)
						throw new AnalysisSnapshotIntegrityError(
							'Published watchlist ranking index is unavailable'
						);
					return rows;
				}, query),
			exclusions: ({ after }) => this.metadata.exclusions(run.runKey, exclusionOffset(after)),
			evidence: (instrumentId) => this.evidence(run, instrumentId)
		};
	}

	private async evidence(
		run: AnalysisRun,
		instrumentId: string
	): Promise<WatchlistPublicationEvidence> {
		if (!run.eligibleInstrumentIds.includes(instrumentId))
			return { instrument: null, row: null, ranking: null, events: [] };
		const location = await this.metadata.locateInstrument(run.runKey, instrumentId);
		if (!location)
			throw new AnalysisSnapshotIntegrityError('Published watchlist evidence is unavailable');
		const {
			part_index: partIndex,
			artifact_sha256: hash,
			receipt_sha256: receipt,
			rank
		} = location;
		const key = `${ANALYSIS_PREFIX}${rankedPartScope(run.runKey, partIndex)}/${hash}.json.gz`;
		const part = await readBufferedArtifact<StoredRankedWatchlistPart>(this.bucket, key).catch(
			(cause: unknown) => {
				if (cause instanceof AnalysisArtifactIntegrityError)
					throw new AnalysisSnapshotIntegrityError('Published watchlist evidence is corrupted', {
						cause
					});
				throw cause;
			}
		);
		if (
			part?.version !== 1 ||
			part.runKey !== run.runKey ||
			part.manifestHash !== run.inputManifestHash ||
			part.partIndex !== partIndex ||
			part.receiptHash !== receipt ||
			part.ranked?.context?.market !== 'JP' ||
			part.ranked.context.session !== run.sessionDate ||
			utcInstant(part.ranked.context.asOf) !== utcInstant(run.inputCutoffAt) ||
			part.ranked.context.config?.version !== run.strategyVersion ||
			!Array.isArray(part.instruments) ||
			!Array.isArray(part.ranked.instruments) ||
			!Array.isArray(part.ranked.candidates) ||
			!Array.isArray(part.ranked.events)
		)
			throw new AnalysisSnapshotIntegrityError('Watchlist evidence does not match the publication');
		const instrument = part.instruments.find(({ id }) => id === instrumentId);
		const row = part.ranked.instruments.find(({ instrument_id }) => instrument_id === instrumentId);
		const candidate = part.ranked.candidates.find(
			({ instrument_id }) => instrument_id === instrumentId
		);
		if (!instrument || !row || Boolean(candidate) !== (rank !== null))
			throw new AnalysisSnapshotIntegrityError(
				'Watchlist evidence does not match the ranking index'
			);
		return {
			instrument,
			row,
			ranking: candidate && rank !== null ? { ...candidate, rank } : null,
			events: part.ranked.events.filter(({ instrument_id }) => instrument_id === instrumentId)
		};
	}

	private async legacyView(
		reference: Pick<WatchlistPublicationView, 'run' | 'publishedAt' | 'stale'>
	): Promise<WatchlistPublicationView> {
		const { run } = reference;
		const snapshot = await this.batch.getResult(run.runKey);
		const result = snapshot?.result;
		if (
			!result ||
			'format' in result ||
			!result.benchmark ||
			!Array.isArray(result.instruments) ||
			!Array.isArray(result.requestedInstrumentIds) ||
			!Array.isArray(result.exclusions) ||
			result.analysis?.market !== 'JP' ||
			result.analysis.session !== run.sessionDate ||
			result.analysis.strategy_version !== run.strategyVersion ||
			!Array.isArray(result.analysis.rankings) ||
			!Array.isArray(result.analysis.instruments) ||
			!Array.isArray(result.analysis.events)
		)
			throw new AnalysisSnapshotIntegrityError('Invalid published watchlist snapshot');
		const { analysis } = result;
		const instruments = new Map(
			result.instruments.map((instrument) => [instrument.id, instrument])
		);
		const read: ReadRankings = async (direction, position, limit, backwards) => {
			const rows = analysis.rankings.filter(
				(row) =>
					(!direction || row.direction === direction) &&
					(backwards ? row.rank < position : row.rank > position)
			);
			if (backwards) rows.reverse();
			return rows.slice(0, limit).map((ranking) => {
				const instrument = instruments.get(ranking.instrument_id);
				if (!instrument) throw new AnalysisSnapshotIntegrityError('Ranking instrument is missing');
				return { instrument, ranking };
			});
		};
		return {
			...reference,
			header: {
				market: 'JP',
				session: run.sessionDate,
				strategyVersion: run.strategyVersion,
				benchmark: result.benchmark,
				requested: result.requestedInstrumentIds.length,
				included: result.instruments.length,
				excludedCount: result.exclusions.length,
				get researchCandidateIds() {
					return selectPrivateResearchCandidates(run, result);
				}
			},
			rankings: (query) => rankingPage(read, query),
			exclusions: async ({ after }) => {
				const start = exclusionOffset(after);
				const end = start + publicationExclusionsPageSize;
				return {
					items: result.exclusions.slice(start, end),
					nextAfter: end < result.exclusions.length ? end : null
				};
			},
			evidence: async (id) => ({
				instrument: instruments.get(id) ?? null,
				row: analysis.instruments.find(({ instrument_id }) => instrument_id === id) ?? null,
				ranking: analysis.rankings.find(({ instrument_id }) => instrument_id === id) ?? null,
				events: analysis.events.filter(({ instrument_id }) => instrument_id === id)
			})
		};
	}
}
