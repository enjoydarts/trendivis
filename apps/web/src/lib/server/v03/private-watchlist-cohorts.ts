import {
	summarizeV03ProspectiveCohorts,
	type V03ProspectiveCohort,
	type V03ProspectiveEvent,
	type V03ProspectiveOutcome
} from '@trendivis/core';
import {
	ANALYSIS_PREFIX,
	AnalysisArtifactIntegrityError,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './artifacts.ts';
import { utcInstant, type PrivateResearchOutput } from './private-research-report.ts';
import { privateWatchlistEntrySchedule } from './private-watchlist-entry.ts';
import { AnalysisRequestError } from './workspace.ts';

export interface PrivateCohortSettings {
	from: string;
	to: string;
	asOf: string;
	direction: 'all' | 'bull' | 'bear';
	scoreThreshold: number;
	costBps: number;
	slippageBps: number;
}

export interface PrivateCohortListItem {
	id: string;
	createdAt: string;
	settings: PrivateCohortSettings;
	eventCount: number;
}

interface CohortVersion {
	strategyId: string;
	strategyVersion: string;
	engineVersion: string;
	count: number;
}

export interface PrivateCohortMockCoverage {
	timelySupportive: number;
	timelyOther: number;
	late: number;
	unverifiedEntry: number;
	noVerifiedReview: number;
}

export interface PrivateCohortReport extends PrivateCohortListItem {
	sourceHash: string;
	cohorts: V03ProspectiveCohort[];
	versions: CohortVersion[];
	offlineMock?: PrivateCohortMockCoverage;
}

interface SourceReview {
	availableAt: string;
	policyStatus: 'offline_mock';
	modelId: string;
	promptVersion: string;
	inputHash: string;
	outputHash: string;
	assessment: PrivateResearchOutput['assessment'];
	evidenceId: string;
}

interface SourceReviewProof extends SourceReview {
	result: keyof PrivateCohortMockCoverage;
	entryOpen: string | null;
	calendarCoverage: string;
}

export interface PrivateCohortSourceOutcome extends V03ProspectiveOutcome {
	reason: string | null;
	entryDate: string | null;
	exitDate: string | null;
	calendarCoverage: string;
	dueAt: string;
	evaluatedAt: string;
	artifactKey: string;
	witnessedAt: string | null;
}

interface PublicationWitness {
	witnessedAt: string;
	publishedAt: string;
	manifestHash: string;
	snapshotHash: string;
}

interface SourceEvent extends V03ProspectiveEvent {
	instrumentId: string;
	firstRunKey: string;
	firstPublishedAt: string;
	firstSessionDate: string;
	inputManifestHash: string;
	inputCutoffAt: string;
	featureVersion: string;
	strategyId: string;
	strategyVersion: string;
	engineVersion: string;
	dataRevision: string;
	direction: 'bull' | 'bear';
	eventDate: string;
	observedDate: string;
	observedAt: string | null;
	publicationWitness: PublicationWitness | null;
	outcomes: PrivateCohortSourceOutcome[];
}

type SourceRow = Omit<SourceEvent, 'outcomes' | 'publicationWitness'> & {
	publicationWitnessJson: string | null;
	outcomesJson: string;
	reviewJson: string | null;
};
export type PrivateCohortSourceEvent = SourceEvent & { offlineMockReview?: SourceReviewProof };

type StoredSourceEvent = Omit<PrivateCohortSourceEvent, 'publicationWitness' | 'outcomes'> & {
	publicationWitness?: PublicationWitness | null;
	outcomes: (Omit<PrivateCohortSourceOutcome, 'witnessedAt'> & { witnessedAt?: string | null })[];
};

export interface PrivateCohortSource {
	parent: PrivateCohortReport;
	version: 1 | 2 | 3;
	events: readonly PrivateCohortSourceEvent[];
}

interface ReportRow {
	id: string;
	created_at: string;
	settings_json: string;
	event_count: number;
	source_hash: string;
	source_key: string;
	report_key: string;
}

type ListRow = Pick<ReportRow, 'id' | 'created_at' | 'settings_json' | 'event_count'>;
type StoredReport = Omit<PrivateCohortReport, 'createdAt'> & { version: 1 | 2 };

const reportVersion = 2;
const sourceVersion = 3;
const day = 24 * 60 * 60 * 1000;
const jstOffset = 9 * 60 * 60 * 1000;
const maxEvents = 5000;
const historyLimit = 20;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const utcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const idPattern = /^[a-f0-9]{64}$/;
const sourcePrefix = 'private/watchlist/cohorts/source';
const reportPrefix = 'private/watchlist/cohorts/report';

function dateUtc(value: string) {
	const ms = Date.parse(value);
	return datePattern.test(value) &&
		Number.isFinite(ms) &&
		new Date(ms).toISOString().slice(0, 10) === value
		? ms
		: NaN;
}

function validateSettings(settings: PrivateCohortSettings, now: number) {
	const { from, to, asOf, direction, scoreThreshold, costBps, slippageBps } = settings;
	const start = dateUtc(from);
	const end = dateUtc(to);
	const cutoff = Date.parse(asOf);
	const within = (value: number, max: number) =>
		Number.isFinite(value) && value >= 0 && value <= max;
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start > end ||
		!utcPattern.test(asOf) ||
		!Number.isFinite(cutoff) ||
		cutoff > now ||
		!new Date(cutoff).toISOString().startsWith(asOf.slice(0, 19)) ||
		end - jstOffset > cutoff ||
		(direction !== 'all' && direction !== 'bull' && direction !== 'bear') ||
		!within(scoreThreshold, 100) ||
		!within(costBps, 1000) ||
		!within(slippageBps, 1000)
	) {
		throw new AnalysisRequestError(
			400,
			'invalid_cohort_settings',
			'Use valid JP dates, cutoff and cohort settings'
		);
	}
	return {
		settings: {
			from,
			to,
			asOf: new Date(cutoff).toISOString(),
			direction,
			scoreThreshold,
			costBps,
			slippageBps
		},
		firstPublication: new Date(start - jstOffset).toISOString(),
		nextPublication: new Date(end - jstOffset + day).toISOString()
	};
}

function listItem(row: ListRow): PrivateCohortListItem {
	return {
		id: row.id,
		createdAt: row.created_at,
		settings: JSON.parse(row.settings_json) as PrivateCohortSettings,
		eventCount: row.event_count
	};
}

function eventVersions(events: readonly SourceEvent[]): CohortVersion[] {
	const grouped = new Map<string, CohortVersion>();
	for (const { strategyId, strategyVersion, engineVersion } of events) {
		const key = JSON.stringify([strategyId, strategyVersion, engineVersion]);
		const group = grouped.get(key);
		if (group) group.count++;
		else grouped.set(key, { strategyId, strategyVersion, engineVersion, count: 1 });
	}
	return [...grouped.keys()].sort().map((key) => grouped.get(key)!);
}

function offlineMockProof(
	event: SourceEvent,
	review: SourceReview | null,
	cutoff: string
): SourceReviewProof | null {
	if (!review || !idPattern.test(review.inputHash) || !idPattern.test(review.outputHash))
		return null;
	const availableAt = utcInstant(review.availableAt);
	const normalizedCutoff = utcInstant(cutoff);
	const published = utcInstant(event.firstPublishedAt);
	const observed = utcInstant(event.observedAt);
	if (
		!availableAt ||
		!normalizedCutoff ||
		!published ||
		!observed ||
		availableAt > normalizedCutoff ||
		availableAt < published ||
		availableAt < observed
	)
		return null;

	const { calendar, entry, coverage } = privateWatchlistEntrySchedule(
		event,
		event.firstPublishedAt
	);
	const day = calendar[entry];
	const entryOpen = utcInstant(day?.opensAt);
	let result: keyof PrivateCohortMockCoverage;
	if (
		!day?.opensAt ||
		!entryOpen ||
		event.outcomes.some(({ entryDate }) => entryDate !== day.date)
	) {
		result = 'unverifiedEntry';
	} else if (availableAt >= entryOpen) {
		result = 'late';
	} else {
		result = review.assessment === 'supportive' ? 'timelySupportive' : 'timelyOther';
	}
	return { ...review, result, entryOpen: day?.opensAt ?? null, calendarCoverage: coverage };
}

export class PrivateWatchlistCohorts {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly now: () => number;

	constructor(db: D1Database, bucket: AnalysisBucket, now: () => number = Date.now) {
		this.db = db;
		this.bucket = bucket;
		this.now = now;
	}

	async run(requested: PrivateCohortSettings): Promise<PrivateCohortReport> {
		const { settings, firstPublication, nextPublication } = validateSettings(requested, this.now());
		// Start with the publication range so the limit applies in index order.
		const directionFilter =
			settings.direction === 'all' ? '' : "AND json_extract(signal.event_json, '$.direction') = ?4";
		const { results } = await this.db
			.prepare(
				`WITH events AS MATERIALIZED (
					SELECT signal.event_id AS eventId, signal.instrument_id AS instrumentId,
						signal.first_run_key AS firstRunKey, signal.first_published_at AS firstPublishedAt,
						signal.first_session_date AS firstSessionDate, signal.first_input_manifest_hash AS inputManifestHash,
						run.input_cutoff_at AS inputCutoffAt, run.feature_version AS featureVersion,
						CASE WHEN publication.witnessed_at IS NOT NULL THEN json_object(
							'witnessedAt', publication.witnessed_at, 'publishedAt', publication.published_at,
							'manifestHash', publication.manifest_hash, 'snapshotHash', publication.snapshot_hash
						) END AS publicationWitnessJson,
						json_extract(signal.event_json, '$.event_date') AS eventDate,
						json_extract(signal.event_json, '$.observed_date') AS observedDate,
						json_extract(signal.event_json, '$.observed_at') AS observedAt,
						json_extract(signal.event_json, '$.strategy_id') AS strategyId,
						json_extract(signal.event_json, '$.strategy_version') AS strategyVersion,
						json_extract(signal.event_json, '$.engine_version') AS engineVersion,
						json_extract(signal.event_json, '$.data_revision') AS dataRevision,
						json_extract(signal.event_json, '$.direction') AS direction,
						json_extract(signal.event_json, '$.score') AS score
					FROM private_watchlist_signals AS signal
					CROSS JOIN analysis_runs AS run ON run.run_key = signal.first_run_key
						AND run.input_manifest_hash = signal.first_input_manifest_hash
						AND run.session_date = signal.first_session_date
						AND run.published_at = signal.first_published_at
					LEFT JOIN private_watchlist_publication_witnesses AS publication ON publication.run_key = run.run_key
						AND publication.published_at = run.published_at
						AND publication.manifest_hash = run.input_manifest_hash
						AND publication.snapshot_hash = run.snapshot_sha256
						AND publication.witnessed_at >= run.published_at AND publication.witnessed_at <= ?3
					WHERE signal.first_published_at >= ?1 AND signal.first_published_at < ?2
						AND signal.first_published_at <= ?3
						AND run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'
						AND run.status = 'complete'
						${directionFilter}
					ORDER BY signal.first_published_at, signal.event_id LIMIT ?5
				)
				SELECT events.*, CASE WHEN (SELECT count(*) FROM events) = ?5 THEN '[]' ELSE (
					SELECT json_group_array(json_object(
						'sessions', evaluation.horizon,
						'status', evaluation.status,
						'reason', json_extract(evaluation.outcome_json, '$.reason'),
						'entryDate', evaluation.entry_date,
						'exitDate', evaluation.exit_date,
						'directionalReturnPct', json_extract(evaluation.outcome_json, '$.directionalReturnPct'),
						'benchmarkExcessPct', json_extract(evaluation.outcome_json, '$.benchmarkExcessPct'),
						'closeToClosePct', json_extract(evaluation.outcome_json, '$.closeToClosePct'),
						'mfePct', json_extract(evaluation.outcome_json, '$.mfePct'),
						'maePct', json_extract(evaluation.outcome_json, '$.maePct'),
						'calendarCoverage', evaluation.calendar_coverage,
						'dueAt', evaluation.due_at,
						'evaluatedAt', evaluation.evaluated_at,
						'artifactKey', evaluation.artifact_key,
						'witnessedAt', receipt.witnessed_at
					) ORDER BY evaluation.horizon)
					FROM private_watchlist_evaluations AS evaluation
					LEFT JOIN private_watchlist_outcome_witnesses AS receipt
						ON receipt.event_id = evaluation.event_id AND receipt.horizon = evaluation.horizon
						AND receipt.entry_date IS evaluation.entry_date AND receipt.exit_date IS evaluation.exit_date
						AND receipt.due_at IS evaluation.due_at AND receipt.evaluated_at IS evaluation.evaluated_at
						AND receipt.status = evaluation.status AND receipt.artifact_key IS evaluation.artifact_key
						AND receipt.outcome_json IS evaluation.outcome_json AND receipt.calendar_coverage = evaluation.calendar_coverage
						AND receipt.witnessed_at >= evaluation.evaluated_at AND receipt.witnessed_at >= evaluation.due_at
							AND receipt.witnessed_at <= ?3
					WHERE evaluation.event_id = events.eventId AND evaluation.status != 'pending'
						AND evaluation.due_at <= ?3 AND evaluation.evaluated_at <= ?3
				) END AS outcomesJson, CASE WHEN review.available_at IS NOT NULL THEN json_object(
					'availableAt', review.available_at, 'policyStatus', review.policy_status,
					'modelId', review.model_id, 'promptVersion', review.prompt_version,
					'inputHash', review.input_hash, 'outputHash', review.output_hash,
					'assessment', json_extract(review.output_en_json, '$.assessment'),
					'evidenceId', 'signal:' || events.eventId
				) END AS reviewJson
				FROM events
				LEFT JOIN private_research_reviews AS review ON review.instrument_id = events.instrumentId
					AND review.session_date = events.firstSessionDate AND review.strategy_version = events.strategyVersion
					AND (SELECT count(*) FROM events) < ?5 AND events.score >= ?6
					AND review.run_key = events.firstRunKey AND review.market = 'JP'
					AND review.availability_version = 1 AND review.available_at <= ?3
					AND review.policy_status = 'offline_mock'
					AND json_extract(review.input_json, '$.version') = 1
					AND json_extract(review.input_json, '$.runKey') = events.firstRunKey
					AND json_extract(review.input_json, '$.instrumentId') = events.instrumentId
					AND json_extract(review.input_json, '$.market') = 'JP'
					AND json_extract(review.input_json, '$.provider') = 'jquants'
					AND json_extract(review.input_json, '$.session') = events.firstSessionDate
					AND json_extract(review.input_json, '$.strategyVersion') = events.strategyVersion
					AND json_extract(review.input_json, '$.featureVersion') = events.featureVersion
					AND json_extract(review.input_json, '$.manifestHash') = events.inputManifestHash
					AND json_extract(review.input_json, '$.asOf') = events.inputCutoffAt
					AND json_extract(review.input_json, '$.publishedAt') = events.firstPublishedAt
					AND json_extract(review.input_json, '$.direction') = events.direction
					AND json_extract(review.input_json, '$.score') = events.score
					AND json_extract(review.input_json, '$.inputRevision') = events.dataRevision
					AND json_extract(review.output_en_json, '$.assessment') IN ('supportive', 'mixed', 'contradicting', 'insufficient')
					AND json_extract(review.output_en_json, '$.assessment') = json_extract(review.output_ja_json, '$.assessment')
					AND EXISTS (
						SELECT 1 FROM json_each(review.input_json, '$.evidence') AS item
						WHERE item.type = 'object' AND json_extract(item.value, '$.id') = 'signal:' || events.eventId
							AND json_extract(item.value, '$.kind') = 'signal'
							AND json_extract(item.value, '$.eventId') = events.eventId
							AND json_extract(item.value, '$.strategyId') = events.strategyId
							AND json_extract(item.value, '$.direction') = events.direction
							AND json_extract(item.value, '$.observedAt') = events.observedAt
					)
					AND EXISTS (
						SELECT 1 FROM json_each(review.output_en_json, '$.evidence_ids') AS citation
						WHERE citation.type = 'text' AND citation.value = 'signal:' || events.eventId
					)
					AND EXISTS (
						SELECT 1 FROM json_each(review.output_ja_json, '$.evidence_ids') AS citation
						WHERE citation.type = 'text' AND citation.value = 'signal:' || events.eventId
					)
				ORDER BY firstPublishedAt, eventId`
			)
			.bind(
				firstPublication,
				nextPublication,
				settings.asOf,
				settings.direction,
				maxEvents + 1,
				settings.scoreThreshold
			)
			.all<SourceRow>();
		if (results.length > maxEvents) {
			throw new AnalysisRequestError(
				422,
				'cohort_too_large',
				'Choose a narrower JP publication date range'
			);
		}
		const offlineMock: PrivateCohortMockCoverage = {
			timelySupportive: 0,
			timelyOther: 0,
			late: 0,
			unverifiedEntry: 0,
			noVerifiedReview: 0
		};
		const events: PrivateCohortSourceEvent[] = results.map(
			({ outcomesJson, reviewJson, publicationWitnessJson, ...row }) => {
				const event = {
					...row,
					publicationWitness:
						publicationWitnessJson === null
							? null
							: (JSON.parse(publicationWitnessJson) as PublicationWitness),
					outcomes: JSON.parse(outcomesJson) as PrivateCohortSourceOutcome[]
				};
				if (event.score === null || event.score < settings.scoreThreshold) return event;
				const review = reviewJson === null ? null : (JSON.parse(reviewJson) as SourceReview);
				const proof = offlineMockProof(event, review, settings.asOf);
				offlineMock[proof?.result ?? 'noVerifiedReview']++;
				return proof
					? {
							...event,
							offlineMockReview: proof,
							offlineMockReviewSupport: proof.result === 'timelySupportive'
						}
					: event;
			}
		);
		const cohorts = summarizeV03ProspectiveCohorts(events, settings);
		const versions = eventVersions(events);
		const source = await writeArtifact(this.bucket, sourcePrefix, {
			version: sourceVersion,
			events
		});
		const id = await sha256(
			new TextEncoder().encode(
				JSON.stringify({ version: sourceVersion, settings, sourceHash: source.hash })
			)
		);
		const previous = await this.get(id);
		if (previous) return previous;

		const report: StoredReport = {
			version: reportVersion,
			id,
			settings,
			eventCount: events.length,
			sourceHash: source.hash,
			cohorts,
			versions,
			offlineMock
		};
		const artifact = await writeArtifact(this.bucket, reportPrefix, report);
		await this.db
			.prepare(
				`INSERT INTO private_watchlist_cohorts
					(id, created_at, settings_json, event_count, source_hash, source_key, report_key)
				VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
			)
			.bind(
				id,
				new Date(this.now()).toISOString(),
				JSON.stringify(settings),
				events.length,
				source.hash,
				source.key,
				artifact.key
			)
			.run();
		const stored = await this.get(id);
		if (!stored) throw new Error('Saved watchlist cohort report is unavailable');
		return stored;
	}

	private cohortRow(id: string) {
		return this.db
			.prepare('SELECT * FROM private_watchlist_cohorts WHERE id = ?')
			.bind(id)
			.first<ReportRow>();
	}

	private async decodeReport(row: ReportRow) {
		const prefix = `${ANALYSIS_PREFIX}${reportPrefix}/`;
		if (
			!row.report_key.startsWith(prefix) ||
			!/^([a-f0-9]{64})\.json\.gz$/.test(row.report_key.slice(prefix.length))
		) {
			throw new AnalysisArtifactIntegrityError(
				'Watchlist cohort report key does not match its namespace'
			);
		}
		const report = await readArtifact<StoredReport>(this.bucket, row.report_key);
		if (
			(report.version !== 1 && report.version !== reportVersion) ||
			(report.version === reportVersion && !report.offlineMock) ||
			report.id !== row.id ||
			report.eventCount !== row.event_count ||
			report.sourceHash !== row.source_hash ||
			JSON.stringify(report.settings) !== row.settings_json
		) {
			throw new AnalysisArtifactIntegrityError(
				'Watchlist cohort report does not match its saved metadata'
			);
		}
		return report;
	}

	async get(id: string): Promise<PrivateCohortReport | null> {
		if (!idPattern.test(id)) return null;
		const row = await this.cohortRow(id);
		if (!row) return null;
		const report = await this.decodeReport(row);
		return this.reportView(row, report);
	}

	private reportView(row: ReportRow, report: StoredReport): PrivateCohortReport {
		return {
			...listItem(row),
			sourceHash: report.sourceHash,
			cohorts: report.cohorts,
			versions: report.versions,
			...(report.version === reportVersion ? { offlineMock: report.offlineMock } : {})
		};
	}

	async readSource(id: string): Promise<PrivateCohortSource | null> {
		if (!idPattern.test(id)) return null;
		const row = await this.cohortRow(id);
		if (!row) return null;
		if (
			!idPattern.test(row.source_hash) ||
			row.source_key !== `${ANALYSIS_PREFIX}${sourcePrefix}/${row.source_hash}.json.gz`
		) {
			throw new AnalysisArtifactIntegrityError(
				'Watchlist cohort source does not match its saved hash'
			);
		}
		const [report, source] = await Promise.all([
			this.decodeReport(row),
			readArtifact<{ version: 1 | 2 | 3; events: StoredSourceEvent[] }>(this.bucket, row.source_key)
		]);
		if (
			(source.version !== sourceVersion && source.version !== report.version) ||
			(source.version === sourceVersion && report.version !== reportVersion) ||
			!Array.isArray(source.events) ||
			source.events.length !== row.event_count ||
			(await sha256(
				new TextEncoder().encode(
					JSON.stringify({
						version: source.version,
						settings: report.settings,
						sourceHash: row.source_hash
					})
				)
			)) !== id
		) {
			throw new AnalysisArtifactIntegrityError(
				'Watchlist cohort source does not match its saved metadata'
			);
		}
		return {
			parent: this.reportView(row, report),
			version: source.version,
			events: source.events.map((event) => ({
				...event,
				publicationWitness:
					source.version === sourceVersion ? (event.publicationWitness ?? null) : null,
				outcomes: event.outcomes.map((outcome) => ({
					...outcome,
					witnessedAt: source.version === sourceVersion ? (outcome.witnessedAt ?? null) : null
				}))
			}))
		};
	}
	async list(): Promise<PrivateCohortListItem[]> {
		const { results } = await this.db
			.prepare(
				`SELECT id, created_at, settings_json, event_count FROM private_watchlist_cohorts
				ORDER BY created_at DESC, id DESC LIMIT ?`
			)
			.bind(historyLimit)
			.all<ListRow>();
		return results.map(listItem);
	}
}
