import type { Session } from '@trendivis/contracts';
import {
	evaluateV03ProspectiveHoldout,
	V03_PROSPECTIVE_HOLDOUT_VERSION,
	type V03HoldoutSettings,
	type V03ProspectiveHoldoutEvent,
	type V03ProspectiveHoldoutReport
} from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	isProviderSession
} from '@trendivis/providers';
import {
	ANALYSIS_PREFIX,
	AnalysisArtifactIntegrityError,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './artifacts.ts';
import { utcInstant } from './private-research-report.ts';
import { PrivateWatchlistCohorts, type PrivateCohortSource } from './private-watchlist-cohorts.ts';
import { AnalysisRequestError } from './workspace.ts';

export interface PrivateWatchlistHoldoutOptions {
	validationFrom?: string;
	testFrom?: string;
	embargoSessions?: number;
}

export interface PrivateWatchlistHoldoutItem {
	id: string;
	parentId: string;
	createdAt: string;
	settings: V03HoldoutSettings;
}

export interface PrivateWatchlistHoldoutPage {
	items: PrivateWatchlistHoldoutItem[];
	older: string | null;
}

export interface PrivateWatchlistHoldoutReport {
	id: string;
	parentId: string;
	createdAt: string;
	sourceHash: string;
	calendarHash: string;
	evaluation: V03ProspectiveHoldoutReport;
}

interface HoldoutRow {
	id: string;
	parent_id: string;
	created_at: string;
	settings_json: string;
	source_hash: string;
	report_key: string;
}

type HoldoutListRow = Pick<HoldoutRow, 'id' | 'parent_id' | 'created_at' | 'settings_json'>;
type StoredHoldout = Omit<PrivateWatchlistHoldoutReport, 'createdAt'>;

interface CalendarEvidence {
	version: typeof V03_PROSPECTIVE_HOLDOUT_VERSION;
	decisionBefore: string;
	calendar: Session[];
}

const digest = /^[a-f0-9]{64}$/;
const pageSize = 20;
const optionFields = new Set(['validationFrom', 'testFrom', 'embargoSessions']);
const day = 24 * 60 * 60 * 1000;
const jstOffset = 9 * 60 * 60 * 1000;
const calendarPrefix = 'private/watchlist/holdouts/calendar';
const reportPrefix = 'private/watchlist/holdouts/report';

function invalidSettings(message: string, status = 422): never {
	throw new AnalysisRequestError(status, 'invalid_private_holdout', message);
}

function invalidCursor(): never {
	throw new AnalysisRequestError(
		400,
		'invalid_private_holdout_cursor',
		'Choose a saved holdout for this cohort'
	);
}

function frozenCalendar(source: PrivateCohortSource, options: PrivateWatchlistHoldoutOptions) {
	const { from, to, asOf } = source.parent.settings;
	const decisions = exchangeSessions('JP', from, to);
	const last = decisions?.at(-1);
	const first = decisions?.[0];
	const lastClose = utcInstant(last?.closesAt);
	const cutoff = utcInstant(asOf);
	if (
		!first ||
		!last ||
		!decisions ||
		decisions.length < 3 ||
		!lastClose ||
		!cutoff ||
		lastClose > cutoff
	) {
		return invalidSettings('Choose a cohort with at least three closed JP trading decisions');
	}
	const validationFrom = options.validationFrom ?? decisions[Math.floor(decisions.length / 3)].date;
	const testFrom = options.testFrom ?? decisions[Math.floor((decisions.length * 2) / 3)].date;
	const embargoSessions = options.embargoSessions ?? 2;
	const validation = decisions.findIndex(({ date }) => date === validationFrom);
	const test = decisions.findIndex(({ date }) => date === testFrom);
	if (
		!isProviderSession(validationFrom) ||
		!isProviderSession(testFrom) ||
		!Number.isSafeInteger(embargoSessions) ||
		embargoSessions < 0 ||
		validation <= embargoSessions ||
		test - embargoSessions <= validation
	) {
		return invalidSettings(
			'Choose ordered JP decision dates with both earlier folds outside the embargo'
		);
	}

	const resolved = freezeProspectiveWatchlistCalendar(source, last.date);
	if (!resolved) return invalidSettings('The JP exchange calendar is unavailable');
	const evidence: CalendarEvidence = {
		version: V03_PROSPECTIVE_HOLDOUT_VERSION,
		...resolved
	};
	const settings: V03HoldoutSettings = {
		firstSession: first.date,
		validationFrom,
		testFrom,
		lastSession: last.date,
		embargoSessions
	};
	return { evidence, settings };
}

export function freezeProspectiveWatchlistCalendar(
	source: PrivateCohortSource,
	lastSession: string
) {
	const { from, to } = source.parent.settings;
	const { from: earliest, to: latest } = exchangeCalendarCoverage('JP');
	const start = source.events.reduce(
		(start, { eventDate }) =>
			isProviderSession(eventDate) && eventDate < start && eventDate >= earliest
				? eventDate
				: start,
		from
	);
	const extended = exchangeSessions('JP', start, latest);
	if (!extended) return null;
	const lastIndex = extended.findIndex(({ date }) => date === lastSession);
	if (lastIndex < 0) return null;
	const nextOpen = extended[lastIndex + 1]?.opensAt;
	const endOfRange = new Date(Date.parse(to) + day - jstOffset).toISOString();
	const decisionBefore = nextOpen && nextOpen < endOfRange ? nextOpen : endOfRange;
	const calendar = extended.slice(0, lastIndex + 61);
	return { decisionBefore, calendar };
}

export function prospectiveWatchlistEvents(
	source: PrivateCohortSource
): V03ProspectiveHoldoutEvent[] {
	return source.events.map((event) => ({
		eventId: event.eventId,
		score: event.score,
		eventDate: event.eventDate,
		observedAt: event.observedAt,
		firstPublishedAt: event.firstPublishedAt,
		publicationWitnessedAt: event.publicationWitness?.witnessedAt ?? null,
		reviewWitnessedAt:
			event.offlineMockReview?.result === 'timelySupportive' &&
			event.offlineMockReview.assessment === 'supportive'
				? event.offlineMockReview.availableAt
				: null,
		outcomes: event.outcomes
	}));
}

async function reportId(
	parentId: string,
	sourceHash: string,
	calendarHash: string,
	settings: V03HoldoutSettings
) {
	return sha256(
		new TextEncoder().encode(
			JSON.stringify({
				version: V03_PROSPECTIVE_HOLDOUT_VERSION,
				parentId,
				sourceHash,
				calendarHash,
				settings
			})
		)
	);
}

function listItem(row: HoldoutListRow): PrivateWatchlistHoldoutItem {
	return {
		id: row.id,
		parentId: row.parent_id,
		createdAt: row.created_at,
		settings: JSON.parse(row.settings_json) as V03HoldoutSettings
	};
}

export class PrivateWatchlistHoldouts {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly cohorts: PrivateWatchlistCohorts;
	private readonly now: () => number;

	constructor(db: D1Database, bucket: AnalysisBucket, now: () => number = Date.now) {
		this.db = db;
		this.bucket = bucket;
		this.cohorts = new PrivateWatchlistCohorts(db, bucket, now);
		this.now = now;
	}

	async run(
		parentId: string,
		options: PrivateWatchlistHoldoutOptions = {}
	): Promise<PrivateWatchlistHoldoutReport> {
		if (
			!options ||
			typeof options !== 'object' ||
			Array.isArray(options) ||
			Object.keys(options).some((field) => !optionFields.has(field))
		) {
			return invalidSettings(
				'Choose validation and test dates and the embargo in JP trading sessions'
			);
		}
		const source = await this.cohorts.readSource(parentId);
		if (!source) return invalidSettings('Choose a saved private cohort report', 404);
		const { evidence, settings } = frozenCalendar(source, options);
		const calendarHash = await sha256(new TextEncoder().encode(JSON.stringify(evidence)));
		const sourceHash = source.parent.sourceHash;
		const id = await reportId(parentId, sourceHash, calendarHash, settings);
		const previous = await this.get(parentId, id);
		if (previous) return previous;

		const { asOf, scoreThreshold, costBps, slippageBps } = source.parent.settings;
		const evaluation = evaluateV03ProspectiveHoldout(
			{
				calendar: evidence.calendar,
				decisionBefore: evidence.decisionBefore,
				asOf,
				scoreThreshold,
				costBps,
				slippageBps,
				events: prospectiveWatchlistEvents(source)
			},
			settings
		);
		const report: StoredHoldout = { id, parentId, sourceHash, calendarHash, evaluation };
		await writeArtifact(this.bucket, calendarPrefix, evidence);
		const saved = await writeArtifact(this.bucket, reportPrefix, report);
		await this.db
			.prepare(
				`INSERT INTO private_watchlist_holdouts (id, parent_id, created_at, settings_json, source_hash, report_key)
			VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
			)
			.bind(
				id,
				parentId,
				new Date(this.now()).toISOString(),
				JSON.stringify(settings),
				sourceHash,
				saved.key
			)
			.run();
		const committed = await this.get(parentId, id);
		if (!committed) throw new Error('Saved private holdout is unavailable');
		return committed;
	}

	async get(parentId: string, id: string): Promise<PrivateWatchlistHoldoutReport | null> {
		if (!digest.test(parentId) || !digest.test(id)) return null;
		const row = await this.db
			.prepare('SELECT * FROM private_watchlist_holdouts WHERE parent_id = ? AND id = ?')
			.bind(parentId, id)
			.first<HoldoutRow>();
		if (!row) return null;
		const prefix = `${ANALYSIS_PREFIX}${reportPrefix}/`;
		if (
			!row.report_key.startsWith(prefix) ||
			!/^([a-f0-9]{64})\.json\.gz$/.test(row.report_key.slice(prefix.length))
		) {
			throw new AnalysisArtifactIntegrityError(
				'Private holdout report key does not match its namespace'
			);
		}
		const report = await readArtifact<StoredHoldout>(this.bucket, row.report_key);
		if (
			report.id !== id ||
			report.parentId !== parentId ||
			report.sourceHash !== row.source_hash ||
			!digest.test(report.calendarHash) ||
			report.evaluation.version !== V03_PROSPECTIVE_HOLDOUT_VERSION ||
			JSON.stringify(report.evaluation.settings) !== row.settings_json ||
			(await reportId(
				parentId,
				row.source_hash,
				report.calendarHash,
				report.evaluation.settings
			)) !== id
		)
			throw new AnalysisArtifactIntegrityError(
				'Private holdout report does not match its saved metadata'
			);
		return { ...report, createdAt: row.created_at };
	}

	async list(parentId: string, before?: string): Promise<PrivateWatchlistHoldoutPage> {
		if (!digest.test(parentId)) return invalidSettings('Choose a valid private cohort report');
		if (before !== undefined && !digest.test(before)) invalidCursor();
		const cursor =
			before === undefined
				? null
				: await this.db
						.prepare(
							'SELECT id, created_at FROM private_watchlist_holdouts WHERE parent_id = ? AND id = ?'
						)
						.bind(parentId, before)
						.first<{ id: string; created_at: string }>();
		if (before !== undefined && cursor === null) invalidCursor();

		const boundary = cursor === null ? '' : 'AND (created_at, id) < (?3, ?4)';
		const { results } = await this.db
			.prepare(
				`SELECT id, parent_id, created_at, settings_json FROM private_watchlist_holdouts
			WHERE parent_id = ?1 ${boundary} ORDER BY created_at DESC, id DESC LIMIT ?2`
			)
			.bind(parentId, pageSize + 1, ...(cursor === null ? [] : [cursor.created_at, cursor.id]))
			.all<HoldoutListRow>();
		const items = results.slice(0, pageSize).map(listItem);
		return { items, older: results.length > pageSize ? (items.at(-1)?.id ?? null) : null };
	}
}
