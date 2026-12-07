import type { Market, Session, SignalEvent } from '@trendivis/contracts';
import {
	evaluateV03Backtest,
	evaluateV03Holdout,
	V03_HOLDOUT_VERSION,
	type V03BacktestInput,
	type V03BacktestReport,
	type V03HoldoutReport
} from '@trendivis/core';
import { isProviderSession } from '@trendivis/providers';
import { readArtifact, sha256, writeArtifact } from './artifacts.ts';
import {
	historicalFixtureUniverse,
	replayHistoricalFixture,
	type HistoricalFixtureUniverseSummary
} from './historical-fixture-replay.ts';
import { utcInstant } from './private-research-report.ts';
import { isFixtureRunPurged } from './retention.ts';
import { AnalysisRequestError, replayFixtureEvents, type AnalysisWorkspace } from './workspace.ts';

interface BacktestRow {
	id: string;
	run_key: string;
	artifact_key: string;
	configuration_json: string;
}

export interface FixtureBacktest {
	id: string;
	runKey: string;
	report: V03BacktestReport & {
		historicalUniverse?: HistoricalFixtureUniverseSummary;
		holdout?: V03HoldoutReport;
	};
}

export interface FixtureHoldoutOptions {
	validationFrom?: string;
	testFrom?: string;
	embargoSessions?: number;
	scoreThreshold?: number;
}

export interface FixtureHoldoutSummary {
	id: string;
	asOf: string;
	createdAt: string;
	validationFrom: string;
	testFrom: string;
	embargoSessions: number;
	scoreThreshold: number;
	costBps: number;
	slippageBps: number;
}

export interface FixtureHoldoutPage {
	items: FixtureHoldoutSummary[];
	older: string | null;
}

const holdoutPageSize = 20;
const digest = /^[a-f0-9]{64}$/;
const hasHoldout =
	"CASE WHEN json_valid(configuration_json) THEN json_type(configuration_json, '$.holdout') = 'object' END";

function invalidHoldoutCursor(): never {
	throw new AnalysisRequestError(
		400,
		'invalid_holdout_cursor',
		'Choose a saved holdout report for this fixture run'
	);
}

const holdoutFields = new Set(['validationFrom', 'testFrom', 'embargoSessions', 'scoreThreshold']);

function invalidHoldout(message: string): never {
	throw new AnalysisRequestError(422, 'invalid_holdout', message);
}

export function parseFixtureHoldout(value: unknown): FixtureHoldoutOptions {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		Object.keys(value).some((field) => !holdoutFields.has(field))
	) {
		return invalidHoldout(
			'Use a holdout object with validationFrom, testFrom, embargoSessions and scoreThreshold'
		);
	}
	const { validationFrom, testFrom, embargoSessions, scoreThreshold } = value as Record<
		string,
		unknown
	>;
	if (
		(validationFrom !== undefined && !isProviderSession(validationFrom)) ||
		(testFrom !== undefined && !isProviderSession(testFrom))
	)
		return invalidHoldout('Use valid ISO trading dates for the validation and test starts');

	if (
		embargoSessions !== undefined &&
		(typeof embargoSessions !== 'number' ||
			!Number.isSafeInteger(embargoSessions) ||
			embargoSessions < 0)
	)
		return invalidHoldout('Choose a nonnegative whole number of embargo sessions');

	if (
		scoreThreshold !== undefined &&
		(typeof scoreThreshold !== 'number' ||
			!Number.isFinite(scoreThreshold) ||
			scoreThreshold < 0 ||
			scoreThreshold > 100)
	)
		return invalidHoldout('Choose a score threshold from 0 to 100');

	return {
		...(validationFrom !== undefined && { validationFrom }),
		...(testFrom !== undefined && { testFrom }),
		...(embargoSessions !== undefined && { embargoSessions }),
		...(scoreThreshold !== undefined && { scoreThreshold })
	};
}

function resolveFixtureHoldout(
	options: FixtureHoldoutOptions,
	calendar: readonly Session[],
	{ firstDecision, lastDecision }: ReturnType<typeof historicalFixtureUniverse>
) {
	const first = calendar.findIndex(({ date }) => date === firstDecision);
	const last = calendar.findIndex(({ date }) => date === lastDecision);
	const length = last - first + 1;
	if (first < 0 || length < 3 || !firstDecision) {
		return invalidHoldout('Choose a fixture run with at least three historical decision sessions');
	}
	const validationFrom = options.validationFrom ?? calendar[first + Math.floor(length / 3)].date;
	const testFrom = options.testFrom ?? calendar[first + Math.floor((length * 2) / 3)].date;
	const embargoSessions = options.embargoSessions ?? 2;
	const validation = calendar.findIndex(({ date }) => date === validationFrom);
	const test = calendar.findIndex(({ date }) => date === testFrom);
	if (
		validation < 0 ||
		test < 0 ||
		first >= validation - embargoSessions ||
		validation >= test - embargoSessions ||
		test > last
	) {
		return invalidHoldout(
			'Choose ordered fixture decision dates with at least one training and validation session before each embargo, or reduce the embargo'
		);
	}
	if (
		calendar.slice(first, last + 1).some(({ opensAt }, index) => {
			const open = utcInstant(opensAt);
			const previousClose = index > 0 ? utcInstant(calendar[first + index - 1].closesAt) : null;
			return !open || (previousClose !== null && open <= previousClose);
		})
	) {
		return invalidHoldout(
			'The selected fold and embargo dates need ordered scheduled opening times'
		);
	}
	return {
		version: V03_HOLDOUT_VERSION,
		settings: {
			firstSession: firstDecision,
			validationFrom,
			testFrom,
			lastSession: lastDecision,
			embargoSessions
		},
		scoreThreshold: options.scoreThreshold ?? 60
	};
}

export class FixtureBacktestStore {
	private readonly workspace: AnalysisWorkspace;

	constructor(workspace: AnalysisWorkspace) {
		this.workspace = workspace;
	}

	private async decode(row: BacktestRow): Promise<FixtureBacktest> {
		return {
			id: row.id,
			runKey: row.run_key,
			report: await readArtifact(this.workspace.bucket, row.artifact_key)
		};
	}

	async get(id: string): Promise<FixtureBacktest | null> {
		const row = await this.workspace.db
			.prepare('SELECT * FROM analysis_backtests WHERE id = ?')
			.bind(id)
			.first<BacktestRow>();
		return row ? this.decode(row) : null;
	}
	async pinned(id: string, market: Market, session?: string) {
		const backtest = await this.get(id);
		if (!backtest) return null;
		const { batch } = this.workspace;
		const reference = await batch.getPublishedReference(market, session, backtest.runKey);
		if (!reference) return null;
		const [snapshot, current] = await Promise.all([
			batch.getResult(backtest.runKey),
			batch.getPublishedReference(market, session)
		]);
		if (
			!snapshot ||
			snapshot.run.status !== 'complete' ||
			snapshot.run.publishedAt !== reference.publishedAt
		)
			return null;
		return {
			backtest,
			publication: {
				...snapshot,
				publishedAt: reference.publishedAt,
				stale: reference.stale || (current !== null && current.run.runKey !== backtest.runKey)
			}
		};
	}

	async latest(runKey: string): Promise<FixtureBacktest | null> {
		const row = await this.workspace.db
			.prepare(
				'SELECT * FROM analysis_backtests WHERE run_key = ? ORDER BY created_at DESC, id DESC LIMIT 1'
			)
			.bind(runKey)
			.first<BacktestRow>();
		return row ? this.decode(row) : null;
	}

	async listHoldouts(runKey: string, before?: string): Promise<FixtureHoldoutPage> {
		if (!digest.test(runKey)) {
			throw new AnalysisRequestError(400, 'invalid_request', 'Choose a valid fixture run key');
		}
		if (before !== undefined && !digest.test(before)) invalidHoldoutCursor();
		await this.workspace.requireRun(runKey);
		const cursor =
			before === undefined
				? null
				: await this.workspace.db
						.prepare(
							`SELECT id, created_at AS createdAt FROM analysis_backtests
				WHERE run_key = ? AND id = ? AND ${hasHoldout}`
						)
						.bind(runKey, before)
						.first<{ id: string; createdAt: string }>();
		if (before !== undefined && !cursor) invalidHoldoutCursor();

		const boundary = cursor ? 'AND (created_at, id) < (?3, ?4)' : '';
		const { results } = await this.workspace.db
			.prepare(
				`SELECT id, as_of AS asOf, created_at AS createdAt,
				json_extract(configuration_json, '$.holdout.settings.validationFrom') AS validationFrom,
				json_extract(configuration_json, '$.holdout.settings.testFrom') AS testFrom,
				json_extract(configuration_json, '$.holdout.settings.embargoSessions') AS embargoSessions,
				json_extract(configuration_json, '$.holdout.scoreThreshold') AS scoreThreshold,
				json_extract(configuration_json, '$.costBps') AS costBps,
				json_extract(configuration_json, '$.slippageBps') AS slippageBps
			FROM analysis_backtests WHERE run_key = ?1 AND ${hasHoldout} ${boundary}
			ORDER BY created_at DESC, id DESC LIMIT ?2`
			)
			.bind(runKey, holdoutPageSize + 1, ...(cursor ? [cursor.createdAt, cursor.id] : []))
			.all<FixtureHoldoutSummary>();
		const items = results.slice(0, holdoutPageSize);
		const older = results.length > holdoutPageSize ? (items.at(-1)?.id ?? null) : null;
		return { items, older };
	}

	async run(
		runKey: string,
		settings: {
			endSession?: string;
			costBps?: number;
			slippageBps?: number;
			historicalUniverse?: boolean;
			holdout?: FixtureHoldoutOptions;
		} = {}
	) {
		const run = await this.workspace.requireRun(runKey);
		if (run.status !== 'complete')
			throw new AnalysisRequestError(
				409,
				'backtest_unavailable',
				'Complete the analysis run first'
			);
		const { fixture, features } = await this.workspace.history(runKey);
		const last = settings.endSession
			? fixture.calendar.find(({ date }) => date === settings.endSession)
			: fixture.calendar.at(-1);
		if (!last || last.date < fixture.session) {
			throw new AnalysisRequestError(
				422,
				'invalid_evaluation_date',
				'Use a fixture trading date on or after the run session'
			);
		}
		const costBps = settings.costBps ?? 10;
		const slippageBps = settings.slippageBps ?? 5;
		if (
			![costBps, slippageBps].every(
				(value) =>
					typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000
			)
		) {
			throw new AnalysisRequestError(
				422,
				'invalid_cost',
				'Trading assumptions must be between 0 and 1000 bps'
			);
		}
		const requestedHoldout =
			settings.holdout === undefined ? null : parseFixtureHoldout(settings.holdout);
		const universe =
			settings.historicalUniverse || requestedHoldout
				? historicalFixtureUniverse(fixture, last.date)
				: null;
		const holdout =
			requestedHoldout && universe
				? resolveFixtureHoldout(requestedHoldout, fixture.calendar, universe)
				: null;
		const cutoff = universe ? utcInstant(last.closesAt) : null;
		const reviews = await this.workspace.research.list(runKey);
		const completedReviews = new Map(
			reviews
				.filter(({ status, availableAt }) => {
					if (status !== 'complete') return false;
					if (!cutoff) return true;
					const available = utcInstant(availableAt);
					return available !== null && available <= cutoff;
				})
				.map((review) => [review.instrumentId, review.availableAt])
		);
		const configuration = {
			runKey,
			market: fixture.market,
			asOf: last.closesAt,
			sourceRevision: run.inputManifestHash,
			featureVersion: run.featureVersion,
			strategyVersion: run.strategyVersion,
			costBps,
			slippageBps,
			reviews: [...completedReviews].sort(([left], [right]) => left.localeCompare(right)),
			universe: fixture.histories.map(({ instrument }) => instrument.id),
			...(universe && {
				historicalUniverse: universe,
				featureHistoryHash: await sha256(new TextEncoder().encode(JSON.stringify(features)))
			}),
			...(holdout && { holdout })
		};
		const configJson = JSON.stringify(configuration);
		const id = await sha256(new TextEncoder().encode(configJson));
		const previous = await this.get(id);
		if (previous) return previous;

		const historical = universe ? replayHistoricalFixture(fixture, features, universe) : null;
		const events = new Map<string, SignalEvent>();
		for (const event of (historical ?? replayFixtureEvents(fixture, features)).events) {
			if (!events.has(event.event_id)) events.set(event.event_id, event);
		}
		const outcomeHistory =
			historical?.outcomeHistory ??
			new Map(fixture.histories.map(({ instrument, bars }) => [instrument.id, { bars }]));
		const evaluation: V03BacktestInput = {
			asOf: last.closesAt,
			calendar: fixture.calendar,
			benchmark: fixture.benchmark.bars,
			costBps,
			slippageBps,
			...(holdout && { scoreThreshold: holdout.scoreThreshold }),
			observations: [...events.values()].map((event) => ({
				event,
				bars: [],
				...outcomeHistory.get(event.instrument_id),
				researchAvailableAt:
					event.observed_date === fixture.session ? completedReviews.get(event.instrument_id) : null
			}))
		};
		const report: FixtureBacktest['report'] = {
			...evaluateV03Backtest(evaluation),
			...(historical && { historicalUniverse: historical.summary }),
			...(holdout && { holdout: evaluateV03Holdout(evaluation, holdout.settings) })
		};
		const artifact = await writeArtifact(this.workspace.bucket, `backtests/${runKey}`, report);
		try {
			await this.workspace.db
				.prepare(
					`
				INSERT INTO analysis_backtests (id, run_key, as_of, configuration_json, artifact_key, created_at)
				VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
			`
				)
				.bind(id, runKey, configuration.asOf, configJson, artifact.key, new Date().toISOString())
				.run();
		} catch (error) {
			if (isFixtureRunPurged(error)) {
				await this.workspace.bucket.delete(artifact.key).catch(() => undefined);
			}
			throw error;
		}
		return { id, runKey, report };
	}
}
