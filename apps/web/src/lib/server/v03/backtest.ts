import type { SignalEvent } from '@trendivis/contracts';
import { evaluateV03Backtest, type V03BacktestReport } from '@trendivis/core';
import { readArtifact, sha256, writeArtifact } from './artifacts.ts';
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
	report: V03BacktestReport;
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

	async latest(runKey: string): Promise<FixtureBacktest | null> {
		const row = await this.workspace.db
			.prepare(
				'SELECT * FROM analysis_backtests WHERE run_key = ? ORDER BY created_at DESC, id DESC LIMIT 1'
			)
			.bind(runKey)
			.first<BacktestRow>();
		return row ? this.decode(row) : null;
	}

	async run(
		runKey: string,
		settings: { endSession?: string; costBps?: number; slippageBps?: number } = {}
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
		const reviews = await this.workspace.research.list(runKey);
		const completedReviews = new Map(
			reviews
				.filter(({ status }) => status === 'complete')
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
			universe: fixture.histories.map(({ instrument }) => instrument.id)
		};
		const configJson = JSON.stringify(configuration);
		const id = await sha256(new TextEncoder().encode(configJson));
		const previous = await this.get(id);
		if (previous) return previous;

		const events = new Map<string, SignalEvent>();
		for (const event of replayFixtureEvents(fixture, features).events) {
			if (!events.has(event.event_id)) events.set(event.event_id, event);
		}
		const bars = new Map(fixture.histories.map((history) => [history.instrument.id, history.bars]));
		const report = evaluateV03Backtest({
			asOf: last.closesAt,
			calendar: fixture.calendar,
			benchmark: fixture.benchmark.bars,
			costBps,
			slippageBps,
			observations: [...events.values()].map((event) => ({
				event,
				bars: bars.get(event.instrument_id) ?? [],
				researchAvailableAt:
					event.observed_date === fixture.session ? completedReviews.get(event.instrument_id) : null
			}))
		});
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
