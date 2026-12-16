export type Direction = 'up' | 'flat' | 'down' | 'abstain';
export type Probabilities = { up: number; flat: number; down: number };

export interface ExperimentTrial {
	id: string;
	sampleId?: string;
	modelId: string;
	market: string;
	instrumentId: string;
	session: string;
	horizon: 1 | 5 | 20;
	inputHash: string;
	promptVersion: string;
	cutoff: string;
	direction: Direction | null;
	probabilities: Probabilities | null;
	actualReturn: number | null;
	cost: number | null;
	costKnown: boolean;
	failed: boolean;
	forecastAt: string;
	actualAt: string | null;
}

export function validateForecast(value: unknown, allowedEvidenceIds: ReadonlySet<string>) {
	if (!value || typeof value !== 'object') throw new Error('invalid_forecast');
	const forecast = value as Record<string, unknown>;
	if (forecast.horizon !== 1 && forecast.horizon !== 5 && forecast.horizon !== 20)
		throw new Error('invalid_horizon');
	const direction = forecast.direction;
	if (direction !== 'up' && direction !== 'flat' && direction !== 'down' && direction !== 'abstain')
		throw new Error('invalid_direction');
	if (
		!Array.isArray(forecast.evidenceIds) ||
		new Set(forecast.evidenceIds).size !== forecast.evidenceIds.length ||
		forecast.evidenceIds.some((id) => typeof id !== 'string' || !allowedEvidenceIds.has(id))
	)
		throw new Error('invalid_evidence');
	const probabilities = forecast.probabilities ?? null;
	if (direction === 'abstain' && probabilities !== null) throw new Error('abstain_probabilities');
	if (probabilities !== null) {
		if (!probabilities || typeof probabilities !== 'object')
			throw new Error('invalid_probabilities');
		const p = probabilities as Record<string, unknown>;
		const values = [p.up, p.flat, p.down];
		if (values.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1))
			throw new Error('invalid_probabilities');
		if (Math.abs((values as number[]).reduce((a, b) => a + b, 0) - 1) > 0.000001)
			throw new Error('invalid_probability_sum');
		const max = Math.max(...(values as number[]));
		const winners = (['up', 'flat', 'down'] as const).filter((k) => p[k] === max);
		if (winners.length !== 1 || winners[0] !== direction)
			throw new Error('probability_direction_mismatch');
	}
	return {
		horizon: forecast.horizon,
		direction,
		probabilities: probabilities as Probabilities | null,
		evidenceIds: [...forecast.evidenceIds] as string[]
	};
}

export function labelReturn(horizon: 1 | 5 | 20, change: number): Exclude<Direction, 'abstain'> {
	const threshold = horizon === 1 ? 0.005 : horizon === 5 ? 0.01 : 0.02;
	return change >= -threshold && change <= threshold ? 'flat' : change > threshold ? 'up' : 'down';
}

export function scoreExperiment(trials: ExperimentTrial[], horizon: 1 | 5 | 20) {
	const selected = trials.filter((trial) => trial.horizon === horizon);
	const labels = ['up', 'flat', 'down'] as const;
	const modelIds = [...new Set(selected.map((trial) => trial.modelId))];
	const eligible = (trial: ExperimentTrial) => {
		const forecast = Date.parse(trial.forecastAt);
		const cutoff = Date.parse(trial.cutoff);
		const observed = Date.parse(trial.actualAt ?? '');
		return (
			trial.actualReturn !== null &&
			Number.isFinite(trial.actualReturn) &&
			forecast <= cutoff &&
			forecast < observed &&
			observed >= cutoff
		);
	};
	const valid = (trial: ExperimentTrial) =>
		eligible(trial) && !trial.failed && trial.direction !== null && trial.direction !== 'abstain';
	const key = (trial: ExperimentTrial) =>
		JSON.stringify([
			trial.sampleId ?? trial.instrumentId,
			trial.market,
			trial.instrumentId,
			trial.session,
			trial.inputHash,
			trial.promptVersion,
			trial.cutoff,
			trial.actualReturn,
			trial.actualAt
		]);
	const samples = new Map<string, Map<string, ExperimentTrial>>();
	for (const trial of selected.filter(valid)) {
		const sample = samples.get(key(trial)) ?? new Map();
		if (!sample.has(trial.modelId)) sample.set(trial.modelId, trial);
		samples.set(key(trial), sample);
	}
	const common = [...samples.values()].filter((sample) => sample.size === modelIds.length);
	const origins = new Set(
		common.flatMap((sample) => [...sample.values()].map((trial) => trial.session))
	);
	const rankable = modelIds.length > 1 && common.length >= 30 && origins.size >= 10;
	const actual = (trial: ExperimentTrial) => labelReturn(horizon, trial.actualReturn!);
	const correct = (items: ExperimentTrial[]) =>
		items.filter((trial) => trial.direction === actual(trial)).length;
	const accuracy = (items: ExperimentTrial[]) =>
		items.length ? correct(items) / items.length : null;
	const withProbabilities = common.filter((sample) =>
		[...sample.values()].every((trial) => trial.probabilities)
	);
	const brierScore = (items: ExperimentTrial[]) =>
		items.length
			? items.reduce(
					(sum, trial) =>
						sum +
						labels.reduce(
							(loss, label) =>
								loss + (trial.probabilities![label] - (actual(trial) === label ? 1 : 0)) ** 2,
							0
						),
					0
				) / items.length
			: null;
	const metrics = modelIds.map((model) => {
		const planned = selected.filter((trial) => trial.modelId === model);
		const independent = planned.filter(valid);
		const paired = common.map((sample) => sample.get(model)!);
		const calibrated = withProbabilities.map((sample) => sample.get(model)!);
		const mature = planned.filter(eligible);
		return {
			model,
			planned: planned.length,
			valid: independent.length,
			failed: planned.filter((trial) => trial.failed).length,
			abstained: planned.filter((trial) => trial.direction === 'abstain').length,
			mature: mature.length,
			correct: correct(independent),
			accuracy: accuracy(independent),
			commonCorrect: correct(paired),
			commonAccuracy: accuracy(paired),
			brier: brierScore(calibrated),
			confusion: labels.map((truth) =>
				labels.map(
					(guess) =>
						independent.filter((trial) => actual(trial) === truth && trial.direction === guess)
							.length
				)
			)
		};
	});
	if (rankable)
		metrics.sort((a, b) => b.commonCorrect - a.commonCorrect || a.model.localeCompare(b.model));
	const attempts = [...new Map(trials.map((trial) => [trial.id, trial])).values()];
	const knownCost = attempts.reduce(
		(sum, trial) => sum + (trial.costKnown ? (trial.cost ?? 0) : 0),
		0
	);
	const shared = common.flatMap((sample) => [...sample.values()]);
	const calibrated = withProbabilities.flatMap((sample) => [...sample.values()]);
	return {
		horizon,
		commonCount: common.length,
		distinctOrigins: origins.size,
		rankable,
		rankStatus: rankable ? 'rankable' : 'collecting',
		commonAccuracy: accuracy(shared),
		modelAccuracy: Object.fromEntries(metrics.map((item) => [item.model, item.accuracy])),
		metrics,
		baselines: labels.map((direction) => ({
			direction,
			correct: common.filter((sample) => actual(sample.values().next().value!) === direction).length
		})),
		brier: brierScore(calibrated),
		brierCount: withProbabilities.length,
		knownCost,
		unknownCostCount: attempts.filter((trial) => !trial.costKnown).length,
		attempts: attempts.length
	};
}

export function demoExperiment(): ExperimentTrial[] {
	return Array.from({ length: 12 }, (_, index) => {
		const session = `2026-11-${String(index + 2).padStart(2, '0')}`;
		const base = {
			sampleId: 'sample-' + index,
			market: index % 2 ? 'JP' : 'US',
			instrumentId: 'fixture-' + index,
			session,
			inputHash: 'fixture:' + index,
			promptVersion: 'fixture-v1',
			cutoff: session + 'T23:00:00Z',
			forecastAt: session + 'T22:00:00Z',
			actualAt: '2026-12-14T23:00:00Z',
			cost: 0,
			costKnown: true
		};
		return ['合成モデル A', '合成モデル B'].flatMap((modelId, modelIndex) =>
			([1, 5, 20] as const).map((horizon) => {
				const failed = modelIndex === 1 && index === 2;
				const direction = failed
					? null
					: index % 4 === 0 && modelIndex === 1
						? ('abstain' as const)
						: ('flat' as const);
				return {
					...base,
					id: index + ':' + modelIndex,
					modelId,
					horizon,
					actualReturn: index % 3 === 0 ? 0.015 : 0,
					direction,
					probabilities: direction === 'flat' ? { up: 0.25, flat: 0.55, down: 0.2 } : null,
					failed
				};
			})
		);
	}).flat();
}
