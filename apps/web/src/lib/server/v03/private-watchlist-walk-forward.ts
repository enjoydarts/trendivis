import type { Session } from '@trendivis/contracts';
import {
	evaluateV03ProspectiveWalkForward,
	planV03ProspectiveWalkForward,
	V03_PROSPECTIVE_WALK_FORWARD_VERSION,
	type V03ProspectiveWalkForwardPlan,
	type V03ProspectiveWalkForwardReport
} from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';
import {
	ANALYSIS_PREFIX,
	AnalysisArtifactIntegrityError,
	readArtifact,
	sha256,
	writeArtifact,
	type AnalysisBucket
} from './artifacts.ts';
import {
	PrivateWatchlistCohorts,
	type PrivateCohortSettings,
	type PrivateCohortSource
} from './private-watchlist-cohorts.ts';
import {
	freezeProspectiveWatchlistCalendar,
	prospectiveWatchlistEvents
} from './private-watchlist-holdouts.ts';
import { AnalysisRequestError } from './workspace.ts';

export interface PrivateWatchlistWalkForwardView {
	id: string;
	parentId: string;
	createdAt: string;
	sourceHash: string;
	calendarHash: string;
	plan: V03ProspectiveWalkForwardPlan;
	report: V03ProspectiveWalkForwardReport | null;
}

interface FrozenCalendar {
	firstSession: string;
	lastSession: string;
	decisionBefore: string;
	calendar: Session[];
}

interface PlanIdentity {
	version: typeof V03_PROSPECTIVE_WALK_FORWARD_VERSION;
	parentId: string;
	sourceHash: string;
	calendarHash: string;
	settings: PrivateCohortSettings;
	plan: V03ProspectiveWalkForwardPlan;
}

interface StoredPlan extends PlanIdentity {
	id: string;
}

interface StoredReport {
	id: string;
	planKey: string;
	report: V03ProspectiveWalkForwardReport;
}

interface PlanRow {
	id: string;
	parent_id: string;
	policy_version: string;
	source_hash: string;
	calendar_hash: string;
	created_at: string;
	plan_key: string;
	report_key: string | null;
	parent_source_hash: string;
	parent_source_key: string;
	parent_settings: string;
}

const version = V03_PROSPECTIVE_WALK_FORWARD_VERSION;
const digest = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const calendarPrefix = 'private/watchlist/walk-forward/calendar';
const planPrefix = 'private/watchlist/walk-forward/plan';
const reportPrefix = 'private/watchlist/walk-forward/report';
const sourcePrefix = 'private/watchlist/cohorts/source';

function hash(value: unknown) {
	return sha256(encoder.encode(JSON.stringify(value)));
}

function artifactKey(prefix: string, hash: string) {
	return `${ANALYSIS_PREFIX}${prefix}/${hash}.json.gz`;
}

function requireNamespace(key: string, prefix: string) {
	const root = `${ANALYSIS_PREFIX}${prefix}/`;
	if (!key.startsWith(root) || !/^[0-9a-f]{64}\.json\.gz$/.test(key.slice(root.length)))
		throw new AnalysisArtifactIntegrityError('Invalid saved walk-forward artifact reference');
}

function unavailablePlan(): never {
	throw new AnalysisRequestError(
		404,
		'private_walk_forward_plan',
		'Choose a saved walk-forward plan for this comparison'
	);
}

function invalidRange(message: string): never {
	throw new AnalysisRequestError(422, 'private_walk_forward_range', message);
}

function frozenCalendar(source: PrivateCohortSource): FrozenCalendar {
	const { from, to } = source.parent.settings;
	const decisions = exchangeSessions('JP', from, to);
	const firstSession = decisions?.[0]?.date;
	const lastSession = decisions?.at(-1)?.date;
	const calendar = lastSession && freezeProspectiveWatchlistCalendar(source, lastSession);
	if (!firstSession || !lastSession || !calendar)
		return invalidRange('Choose a comparison with a complete JP exchange calendar');
	return { firstSession, lastSession, ...calendar };
}

function makePlan(calendar: FrozenCalendar, settings: PrivateCohortSettings) {
	return planV03ProspectiveWalkForward({ ...calendar, asOf: settings.asOf });
}

export class PrivateWatchlistWalkForward {
	private readonly db: D1Database;
	private readonly bucket: AnalysisBucket;
	private readonly cohorts: PrivateWatchlistCohorts;
	private readonly now: () => number;

	constructor(db: D1Database, bucket: AnalysisBucket, now: () => number = Date.now) {
		this.db = db;
		this.bucket = bucket;
		this.now = now;
		this.cohorts = new PrivateWatchlistCohorts(db, bucket, now);
	}

	private async source(parentId: string) {
		const source = await this.cohorts.readSource(parentId);
		if (!source)
			throw new AnalysisRequestError(
				404,
				'private_walk_forward_parent',
				'Choose a saved private comparison'
			);
		if (source.version !== 3)
			throw new AnalysisRequestError(
				422,
				'private_walk_forward_legacy_source',
				'Create a current-format private comparison to use walk-forward evaluation'
			);
		return source;
	}

	private find(parentId: string, planId?: string) {
		const filter =
			planId === undefined
				? 'plan.policy_version = ?2 AND plan.source_hash = parent.source_hash'
				: 'plan.id = ?2';
		return this.db
			.prepare(
				`
			SELECT plan.*, parent.source_hash AS parent_source_hash, parent.source_key AS parent_source_key,
			       parent.settings_json AS parent_settings
			FROM private_watchlist_walk_forward_plans AS plan
			JOIN private_watchlist_cohorts AS parent ON parent.id = plan.parent_id
			WHERE plan.parent_id = ?1 AND ${filter}`
			)
			.bind(parentId, planId ?? version)
			.first<PlanRow>();
	}

	private async readPlan(row: PlanRow) {
		requireNamespace(row.plan_key, planPrefix);
		if (
			row.policy_version !== version ||
			!digest.test(row.source_hash) ||
			row.source_hash !== row.parent_source_hash ||
			row.parent_source_key !== artifactKey(sourcePrefix, row.source_hash) ||
			!digest.test(row.calendar_hash)
		)
			throw new AnalysisArtifactIntegrityError(
				'Walk-forward plan does not match its parent source'
			);
		const [stored, calendar] = await Promise.all([
			readArtifact<StoredPlan>(this.bucket, row.plan_key),
			readArtifact<FrozenCalendar>(this.bucket, artifactKey(calendarPrefix, row.calendar_hash))
		]);
		const { id, ...identity } = stored;
		if (
			id !== row.id ||
			identity.version !== row.policy_version ||
			identity.parentId !== row.parent_id ||
			identity.sourceHash !== row.source_hash ||
			identity.calendarHash !== row.calendar_hash ||
			JSON.stringify(identity.settings) !== row.parent_settings ||
			(await hash(identity)) !== id ||
			JSON.stringify(makePlan(calendar, identity.settings)) !== JSON.stringify(identity.plan)
		)
			throw new AnalysisArtifactIntegrityError(
				'Walk-forward plan does not match its frozen calendar and settings'
			);
		return { stored, calendar };
	}

	private async view(row: PlanRow, stored: StoredPlan): Promise<PrivateWatchlistWalkForwardView> {
		let report: V03ProspectiveWalkForwardReport | null = null;
		if (row.report_key !== null) {
			requireNamespace(row.report_key, reportPrefix);
			const saved = await readArtifact<StoredReport>(this.bucket, row.report_key);
			if (
				saved.id !== stored.id ||
				saved.planKey !== row.plan_key ||
				JSON.stringify(saved.report.plan) !== JSON.stringify(stored.plan)
			)
				throw new AnalysisArtifactIntegrityError(
					'Walk-forward report does not match its saved plan'
				);
			report = saved.report;
		}
		const { id, parentId, sourceHash, calendarHash, plan } = stored;
		return { id, parentId, createdAt: row.created_at, sourceHash, calendarHash, plan, report };
	}

	async getPlan(
		parentId: string,
		planId?: string
	): Promise<PrivateWatchlistWalkForwardView | null> {
		if (!digest.test(parentId) || (planId !== undefined && !digest.test(planId))) return null;
		const row = await this.find(parentId, planId);
		if (!row) return null;
		const { stored } = await this.readPlan(row);
		return this.view(row, stored);
	}

	async createPlan(parentId: string): Promise<PrivateWatchlistWalkForwardView> {
		const source = await this.source(parentId);
		const existing = await this.getPlan(parentId);
		if (existing) return existing;
		const calendar = frozenCalendar(source);
		const { settings, sourceHash } = source.parent;
		let plan: V03ProspectiveWalkForwardPlan;
		try {
			plan = makePlan(calendar, settings);
		} catch {
			return invalidRange(
				'Choose a longer JP comparison with all decision sessions closed at its cutoff'
			);
		}
		const { hash: calendarHash } = await writeArtifact(this.bucket, calendarPrefix, calendar);
		const identity: PlanIdentity = { version, parentId, sourceHash, calendarHash, settings, plan };
		const id = await hash(identity);
		const { key } = await writeArtifact(this.bucket, planPrefix, { id, ...identity });
		const createdAt =
			this.now === Date.now ? "max(?7, strftime('%Y-%m-%dT%H:%M:%fZ','now'))" : '?7';
		await this.db
			.prepare(
				`
			INSERT INTO private_watchlist_walk_forward_plans
				(id,parent_id,policy_version,source_hash,calendar_hash,plan_key,created_at)
			SELECT ?1,?2,?3,?4,?5,?6,${createdAt}
			FROM private_watchlist_cohorts WHERE id = ?2 AND source_hash = ?4 AND settings_json = ?8
			ON CONFLICT(parent_id,policy_version,source_hash) DO NOTHING`
			)
			.bind(
				id,
				parentId,
				version,
				sourceHash,
				calendarHash,
				key,
				new Date(this.now()).toISOString(),
				JSON.stringify(settings)
			)
			.run();
		const saved = await this.getPlan(parentId);
		if (!saved || saved.id !== id)
			throw new AnalysisArtifactIntegrityError(
				'Saved walk-forward plan does not match its frozen inputs'
			);
		return saved;
	}

	async evaluate(parentId: string, planId: string): Promise<PrivateWatchlistWalkForwardView> {
		if (!digest.test(parentId) || !digest.test(planId)) return unavailablePlan();
		const row = await this.find(parentId, planId);
		if (!row) return unavailablePlan();
		const { stored, calendar } = await this.readPlan(row);
		if (row.report_key !== null) return this.view(row, stored);
		const source = await this.source(parentId);
		const { settings } = stored;
		if (
			source.parent.sourceHash !== stored.sourceHash ||
			JSON.stringify(source.parent.settings) !== JSON.stringify(settings)
		)
			throw new AnalysisArtifactIntegrityError(
				'Saved comparison changed after preparing the walk-forward plan'
			);

		const { asOf, scoreThreshold, costBps, slippageBps } = settings;
		const report = evaluateV03ProspectiveWalkForward(
			{
				calendar: calendar.calendar,
				decisionBefore: calendar.decisionBefore,
				asOf,
				scoreThreshold,
				costBps,
				slippageBps,
				events: prospectiveWatchlistEvents(source)
			},
			stored.plan
		);
		const artifact: StoredReport = { id: planId, planKey: row.plan_key, report };
		const { key } = await writeArtifact(this.bucket, reportPrefix, artifact);
		await this.db
			.prepare(
				`
			UPDATE private_watchlist_walk_forward_plans SET report_key = ?1
			WHERE parent_id = ?2 AND id = ?3 AND plan_key = ?4 AND report_key IS NULL
			  AND EXISTS (SELECT 1 FROM private_watchlist_cohorts
			              WHERE id = ?2 AND source_hash = ?5 AND settings_json = ?6)`
			)
			.bind(key, parentId, planId, row.plan_key, stored.sourceHash, JSON.stringify(settings))
			.run();
		const saved = await this.getPlan(parentId, planId);
		if (!saved?.report || JSON.stringify(saved.report) !== JSON.stringify(report))
			throw new AnalysisArtifactIntegrityError('Saved walk-forward evaluation is unavailable');
		return saved;
	}
}
