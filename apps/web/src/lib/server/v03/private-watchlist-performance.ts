import {
	summarizeV03ProspectiveCohorts,
	V03_STRATEGIES,
	type V03ProspectiveCohort,
	type V03ProspectiveEvent,
	type V03ProspectiveHorizon
} from '@trendivis/core';
import { AnalysisArtifactIntegrityError, type AnalysisBucket } from './artifacts.ts';
import { utcInstant } from './private-research-report.ts';
import {
	PrivateWatchlistCohorts,
	type PrivateCohortSource,
	type PrivateCohortSourceEvent
} from './private-watchlist-cohorts.ts';
import { AnalysisRequestError } from './workspace.ts';

type Horizon = V03ProspectiveHorizon['sessions'];
type CohortKind = V03ProspectiveCohort['kind'];
type MonthlyCohort = Pick<
	V03ProspectiveHorizon,
	'completed' | 'meanNetPct' | 'benchmarkCount' | 'meanNetBenchmarkExcessPct'
> & { kind: CohortKind };

export interface PrivateWatchlistPerformanceView {
	strategy: string | null;
	horizon: Horizon;
	strategies: string[];
	reviewAvailable: boolean;
	cohorts: { kind: CohortKind; eventCount: number; outcome: V03ProspectiveHorizon }[];
	months: { month: string; cohorts: MonthlyCohort[] }[];
}

interface EligibleEvent extends V03ProspectiveEvent {
	strategy: string;
	month: string;
}

const horizons: ReadonlySet<number> = new Set<Horizon>([1, 5, 20, 60]);
const knownStrategies: ReadonlySet<string> = new Set(V03_STRATEGIES);
const jstOffset = 9 * 60 * 60 * 1000;

function invalidFilter(): never {
	throw new AnalysisRequestError(
		400,
		'invalid_performance_filter',
		'Choose a strategy and holding period available for this saved comparison'
	);
}

function timelySupportiveReview(
	event: PrivateCohortSourceEvent,
	publication: string,
	cutoff: string
): boolean {
	const proof = event.offlineMockReview;
	if (
		event.offlineMockReviewSupport !== true ||
		proof?.policyStatus !== 'offline_mock' ||
		proof.assessment !== 'supportive' ||
		proof.result !== 'timelySupportive'
	)
		return false;
	const available = utcInstant(proof.availableAt);
	const entry = utcInstant(proof.entryOpen);
	const observed = utcInstant(event.observedAt);
	return (
		available !== null &&
		entry !== null &&
		observed !== null &&
		available >= publication &&
		available >= observed &&
		available <= cutoff &&
		available < entry
	);
}

function eligibleEvents(source: PrivateCohortSource, horizon: Horizon, reviewAvailable: boolean) {
	const { from, to, direction, asOf } = source.parent.settings;
	const cutoff = utcInstant(asOf);
	if (!cutoff) throw new AnalysisArtifactIntegrityError('Invalid saved comparison cutoff');
	const seen = new Set<string>();
	const eligible: EligibleEvent[] = [];
	for (const event of source.events) {
		const publication = utcInstant(event.firstPublishedAt);
		if (!publication || seen.has(event.eventId))
			throw new AnalysisArtifactIntegrityError(
				'Invalid first-publication evidence in saved comparison'
			);
		seen.add(event.eventId);
		const localDate = new Date(Date.parse(publication) + jstOffset).toISOString().slice(0, 10);
		if (
			publication > cutoff ||
			localDate < from ||
			localDate > to ||
			(direction !== 'all' && event.direction !== direction)
		)
			continue;
		eligible.push({
			eventId: event.eventId,
			score: event.score,
			strategy: event.strategyId,
			month: localDate.slice(0, 7),
			offlineMockReviewSupport:
				reviewAvailable && timelySupportiveReview(event, publication, cutoff),
			outcomes: event.outcomes.filter((row) => {
				if (row.sessions !== horizon) return false;
				const due = utcInstant(row.dueAt);
				const evaluated = utcInstant(row.evaluatedAt);
				return due !== null && evaluated !== null && due <= cutoff && evaluated <= cutoff;
			})
		});
	}
	return eligible;
}

export class PrivateWatchlistPerformance {
	private readonly cohorts: PrivateWatchlistCohorts;

	constructor(db: D1Database, bucket: AnalysisBucket) {
		this.cohorts = new PrivateWatchlistCohorts(db, bucket);
	}

	async get(
		parentId: string,
		{ strategy, horizon = 1 }: { strategy?: string; horizon?: Horizon } = {}
	): Promise<PrivateWatchlistPerformanceView | null> {
		if (!horizons.has(horizon) || (strategy !== undefined && !knownStrategies.has(strategy)))
			return invalidFilter();
		const source = await this.cohorts.readSource(parentId);
		if (!source) return null;
		const reviewAvailable = source.version !== 1 && source.parent.offlineMock !== undefined;
		const eligible = eligibleEvents(source, horizon, reviewAvailable);
		const present = new Set(eligible.map((event) => event.strategy));
		const strategies = V03_STRATEGIES.filter((id) => present.has(id)).sort();
		if (strategy !== undefined && !present.has(strategy)) return invalidFilter();

		const selected =
			strategy === undefined ? eligible : eligible.filter((event) => event.strategy === strategy);
		const settings = source.parent.settings;
		const summarize = (events: EligibleEvent[]) =>
			summarizeV03ProspectiveCohorts(events, settings).map(({ kind, eventCount, horizons }) => ({
				kind,
				eventCount,
				outcome: horizons.find(({ sessions }) => sessions === horizon)!
			}));

		const months = new Map<string, EligibleEvent[]>();
		for (const event of selected) {
			const month = months.get(event.month) ?? [];
			month.push(event);
			months.set(event.month, month);
		}
		return {
			strategy: strategy ?? null,
			horizon,
			strategies,
			reviewAvailable,
			cohorts: summarize(selected),
			months: [...months.keys()].sort().map((month) => ({
				month,
				cohorts: summarize(months.get(month)!).map(({ kind, outcome }) => ({
					kind,
					completed: outcome.completed,
					meanNetPct: outcome.meanNetPct,
					benchmarkCount: outcome.benchmarkCount,
					meanNetBenchmarkExcessPct: outcome.meanNetBenchmarkExcessPct
				}))
			}))
		};
	}
}
