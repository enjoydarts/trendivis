import type { Session, Signal } from '@trendivis/contracts';
import { evaluateOutcomes, summarizeOutcomes } from '@trendivis/core';
import type { FixtureSeries } from './fixture-data.ts';

interface OutcomeJob {
	id: string;
	asOf: string;
	historyRevision: string;
}

export function executeOutcomeJob(
	job: OutcomeJob,
	signals: readonly Signal[],
	series: readonly FixtureSeries[],
	sessions: readonly Session[]
) {
	const benchmark = series.find(({ instrument }) => instrument.asset === 'index');
	const histories = new Map(series.map(({ instrument, bars }) => [instrument.id, bars]));

	const records = signals.flatMap((signal) => {
		const bars = histories.get(signal.instrumentId);
		if (!bars) throw new Error('Outcome target history is missing');
		const comparison =
			benchmark?.instrument.id === signal.instrumentId ? undefined : benchmark?.bars;
		return evaluateOutcomes(signal, bars, sessions, job.asOf, comparison).map((outcome) => ({
			signalId: signal.id,
			revision: job.historyRevision,
			outcome
		}));
	});
	const outcomes = records.map(({ outcome }) => outcome);
	return {
		job,
		records,
		backtest: {
			outcomeJobId: job.id,
			benchmarkInstrumentId: benchmark?.instrument.id ?? null,
			summary: summarizeOutcomes(outcomes),
			horizons: [1, 5, 20, 60].map((horizon) => ({
				horizon,
				summary: summarizeOutcomes(outcomes.filter((outcome) => outcome.horizon === horizon))
			}))
		}
	};
}
