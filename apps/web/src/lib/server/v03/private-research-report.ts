import type { Instrument, Market, PriceBasis, SignalEvent } from '@trendivis/contracts';
import {
	V03_STRATEGIES,
	type V03Direction,
	type V03InstrumentAnalysis,
	type V03RankedCandidate,
	type V03Strategy
} from '@trendivis/core';
import { isProviderSession } from '@trendivis/providers';
import type { AnalysisRun } from './batch.ts';
import type { WatchlistAnalysisPublication } from './watchlist-workspace.ts';

export const PRIVATE_RESEARCH_MODEL = 'private-offline-mock-v1';
export const PRIVATE_RESEARCH_PROMPT_VERSION = 'technical-evidence-v1';

type ResearchLocale = 'en' | 'ja';
const featureUnits = {
	adx_14: 'index',
	atr_pct: 'percent',
	mfi_14: 'index',
	relative_strength_20: 'percentage_points',
	relative_strength_60: 'percentage_points',
	rsi_14: 'index',
	rvol_20: 'ratio'
} as const;
const scoreGroups = ['trend', 'momentum', 'volume', 'structure', 'relative'] as const;
const strategies = new Set<string>(V03_STRATEGIES);
type Feature = keyof typeof featureUnits;

export type PrivateResearchEvidence = { id: string } & (
	| { kind: 'feature'; feature: Feature; value: number; unit: (typeof featureUnits)[Feature] }
	| {
			kind: 'signal';
			eventId: string;
			strategyId: V03Strategy;
			direction: V03Direction;
			observedAt: string;
	  }
	| { kind: 'score'; group: (typeof scoreGroups)[number] | 'penalty'; value: number }
);

export interface PrivateResearchInput {
	version: 1;
	runKey: string;
	market: 'JP';
	session: string;
	asOf: string;
	publishedAt: string;
	instrumentId: string;
	provider: 'jquants';
	manifestHash: string;
	featureVersion: string;
	strategyVersion: string;
	inputRevision: string;
	priceBasis: PriceBasis;
	qualityFlags: string[];
	direction: V03Direction;
	score: number;
	grade: 'S' | 'A';
	evidence: PrivateResearchEvidence[];
}

export interface PrivateResearchOutput {
	summary: string;
	bullish_factors: string[];
	bearish_factors: string[];
	risk_factors: string[];
	catalysts: string[];
	invalidation_conditions: string[];
	evidence_ids: string[];
	assessment: 'supportive' | 'mixed' | 'contradicting' | 'insufficient';
}

type EligibleCandidate = V03RankedCandidate &
	Pick<PrivateResearchInput, 'direction' | 'score' | 'grade'>;
const digest = /^[a-f0-9]{64}$/;
const eventIdPattern = /^[\w.!~*'():%-]{1,240}$/;

export function utcInstant(value: string | null | undefined): string | null {
	const match = value?.match(
		/^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/
	);
	return match && isProviderSession(match[1].slice(0, 10))
		? `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`
		: null;
}

function eligibleCandidate(value: V03RankedCandidate): value is EligibleCandidate {
	return (
		value.research_eligible === true &&
		(value.grade === 'S' || value.grade === 'A') &&
		(value.direction === 'bull' || value.direction === 'bear') &&
		value.score !== null &&
		Number.isFinite(value.score) &&
		value.score >= 0 &&
		value.score <= 100 &&
		Number.isSafeInteger(value.rank) &&
		value.rank >= 1
	);
}

export function buildPrivateResearchInput(
	run: AnalysisRun,
	publication: WatchlistAnalysisPublication,
	instrumentId: string
): PrivateResearchInput | null {
	const { analysis } = publication;
	return buildPrivateResearchEvidenceInput(
		run,
		{
			market: analysis.market,
			session: analysis.session,
			strategyVersion: analysis.strategy_version
		},
		{
			instrument: publication.instruments.find(({ id }) => id === instrumentId) ?? null,
			ranking:
				analysis.rankings.find(({ instrument_id }) => instrument_id === instrumentId) ?? null,
			row: analysis.instruments.find(({ instrument_id }) => instrument_id === instrumentId) ?? null,
			events: analysis.events
		},
		instrumentId
	);
}

export function buildPrivateResearchEvidenceInput(
	run: AnalysisRun,
	context: { market: Market; session: string; strategyVersion: string },
	{
		instrument,
		row,
		ranking: candidate,
		events: publishedEvents
	}: {
		instrument: Instrument | null;
		row: V03InstrumentAnalysis | null;
		ranking: V03RankedCandidate | null;
		events: readonly SignalEvent[];
	},
	instrumentId: string
): PrivateResearchInput | null {
	const { market, sessionDate, inputCutoffAt, publishedAt, featureVersion, strategyVersion } = run;
	const asOf = utcInstant(inputCutoffAt);
	const published = utcInstant(publishedAt);
	if (
		run.status !== 'complete' ||
		market !== 'JP' ||
		!asOf ||
		!publishedAt ||
		!published ||
		published < asOf ||
		!digest.test(run.runKey) ||
		!digest.test(run.inputManifestHash) ||
		context.market !== market ||
		context.session !== sessionDate ||
		context.strategyVersion !== strategyVersion ||
		!run.eligibleInstrumentIds.includes(instrumentId)
	)
		return null;

	if (
		!instrument ||
		instrument.id !== instrumentId ||
		instrument.provider !== 'jquants' ||
		instrument.market !== market ||
		instrument.currency !== 'JPY' ||
		(instrument.asset !== 'stock' && instrument.asset !== 'etf') ||
		!candidate ||
		candidate.instrument_id !== instrumentId ||
		!eligibleCandidate(candidate) ||
		candidate.market !== market ||
		candidate.session !== sessionDate ||
		!row ||
		row.instrument_id !== instrumentId ||
		row.eligibility.status !== 'eligible'
	)
		return null;

	const { snapshot } = row;
	const { grade, direction, score } = candidate;
	const directionalScore = row.scores[direction];
	const snapshotAvailable = utcInstant(snapshot?.available_at);
	if (
		!snapshot ||
		!snapshotAvailable ||
		snapshotAvailable > asOf ||
		snapshot.instrument_id !== instrumentId ||
		snapshot.market !== market ||
		snapshot.session !== sessionDate ||
		snapshot.feature_version !== featureVersion ||
		!/^sha256:[a-f0-9]{64}$/.test(snapshot.input_revision) ||
		directionalScore.status !== 'scored' ||
		directionalScore.score !== score ||
		directionalScore.grade !== grade ||
		row.candidate?.direction !== direction ||
		row.candidate.grade !== grade ||
		row.candidate.score !== score
	)
		return null;

	const eventIds = new Set(candidate.event_ids);
	const events = publishedEvents.filter(({ event_id }) => eventIds.has(event_id));
	if (
		eventIds.size === 0 ||
		eventIds.size > V03_STRATEGIES.length ||
		eventIds.size !== candidate.event_ids.length ||
		events.length !== eventIds.size ||
		new Set(events.map(({ event_id }) => event_id)).size !== eventIds.size
	)
		return null;
	const evidence: PrivateResearchEvidence[] = [];
	for (const event of [...events].sort((a, b) =>
		a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0
	)) {
		const { event_id, strategy_id, observed_at } = event;
		const observed = utcInstant(observed_at);
		if (
			!eventIdPattern.test(event_id) ||
			!observed_at ||
			!observed ||
			observed > asOf ||
			observed < snapshotAvailable ||
			event.instrument_id !== instrumentId ||
			event.direction !== direction ||
			event.score !== score ||
			event.observed_date !== sessionDate ||
			!isProviderSession(event.event_date) ||
			event.event_date > sessionDate ||
			event.strategy_version !== strategyVersion ||
			event.engine_version !== featureVersion ||
			event.data_revision !== snapshot.input_revision ||
			!strategies.has(strategy_id) ||
			!candidate.strategy_ids.includes(strategy_id as V03Strategy) ||
			!row.candidate.event_ids.includes(event_id)
		)
			return null;
		evidence.push({
			id: `signal:${event_id}`,
			kind: 'signal',
			eventId: event_id,
			strategyId: strategy_id as V03Strategy,
			direction,
			observedAt: observed_at
		});
	}
	for (const feature of Object.keys(featureUnits) as Feature[]) {
		const value = snapshot.features[feature];
		if (
			snapshot.validity[feature] === true &&
			typeof value === 'number' &&
			Number.isFinite(value)
		) {
			evidence.push({
				id: `feature:${feature}`,
				kind: 'feature',
				feature,
				value,
				unit: featureUnits[feature]
			});
		}
	}
	for (const group of [...scoreGroups, 'penalty'] as const) {
		const value = group === 'penalty' ? directionalScore.penalty : directionalScore.groups?.[group];
		if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) {
			evidence.push({ id: `score:${group}`, kind: 'score', group, value });
		}
	}
	return {
		version: 1,
		runKey: run.runKey,
		market,
		session: sessionDate,
		asOf: inputCutoffAt,
		publishedAt,
		instrumentId,
		provider: instrument.provider,
		manifestHash: run.inputManifestHash,
		featureVersion,
		strategyVersion,
		inputRevision: snapshot.input_revision,
		priceBasis: snapshot.price_basis,
		direction,
		score,
		grade,
		qualityFlags: [
			...new Set(snapshot.quality_flags.filter((flag) => /^[a-z][a-z0-9_]{0,63}$/.test(flag)))
		]
			.sort()
			.slice(0, 12),
		evidence
	};
}

export function selectPrivateResearchCandidates(
	run: AnalysisRun,
	publication: WatchlistAnalysisPublication
): string[] {
	const candidates = publication.analysis.rankings
		.filter(eligibleCandidate)
		.sort(
			(a, b) =>
				Number(b.grade === 'S') - Number(a.grade === 'S') ||
				a.rank - b.rank ||
				b.score - a.score ||
				(a.instrument_id < b.instrument_id ? -1 : a.instrument_id > b.instrument_id ? 1 : 0)
		);
	const selected = new Set<string>();
	for (const { instrument_id } of candidates) {
		if (buildPrivateResearchInput(run, publication, instrument_id)) selected.add(instrument_id);
		if (selected.size === 5) break;
	}
	return [...selected];
}

const textFields = [
	'bullish_factors',
	'bearish_factors',
	'risk_factors',
	'catalysts',
	'invalidation_conditions'
] as const;
const outputFields = ['summary', 'assessment', 'evidence_ids', ...textFields];
const assessments = ['supportive', 'mixed', 'contradicting', 'insufficient'];

function validText(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= 400;
}

export function validatePrivateResearchOutput(
	value: unknown,
	evidence: readonly PrivateResearchEvidence[]
): PrivateResearchOutput {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		Object.keys(value).length !== outputFields.length ||
		!outputFields.every((field) => Object.hasOwn(value, field))
	)
		throw new Error('Invalid private research report fields');
	const output = value as Partial<PrivateResearchOutput>;
	if (
		!validText(output.summary) ||
		!assessments.includes(output.assessment ?? '') ||
		textFields.some((field) => {
			const items = output[field];
			return !Array.isArray(items) || items.length > 12 || !items.every(validText);
		}) ||
		output.catalysts?.length !== 0 ||
		!Array.isArray(output.evidence_ids) ||
		(output.evidence_ids.length === 0 && output.assessment !== 'insufficient')
	) {
		throw new Error('Invalid private research report content');
	}
	const allowed = new Set(evidence.map(({ id }) => id));
	if (
		new Set(output.evidence_ids).size !== output.evidence_ids.length ||
		output.evidence_ids.some((id) => !allowed.has(id))
	)
		throw new Error('Invalid private research citations');
	return output as PrivateResearchOutput;
}

const strategyNames = {
	breakout_20: ['20-session breakout', '20取引日高値の突破'],
	breakdown_20: ['20-session breakdown', '20取引日安値の下抜け'],
	trend_follow: ['Trend continuation', 'トレンド継続'],
	golden_dead_cross: ['Moving-average cross', '移動平均線の交差'],
	pullback: ['Pullback', '押し目からの回復'],
	reversal: ['Reversal', '反転'],
	squeeze: ['Range expansion', '値幅の拡大'],
	relative_strength: ['Relative strength', '相対強度'],
	accumulation: ['Accumulation', '出来高を伴う持ち合い'],
	momentum: ['Momentum', 'モメンタム'],
	exhaustion: ['Trend exhaustion', 'トレンドの勢い低下']
} satisfies Record<V03Strategy, readonly [string, string]>;

const scoreGroupNames = {
	trend: ['trend', 'トレンド'],
	momentum: ['momentum', 'モメンタム'],
	volume: ['volume', '出来高'],
	structure: ['structure', '価格構造'],
	relative: ['relative strength', '相対強度']
} satisfies Record<(typeof scoreGroups)[number], readonly [string, string]>;

export function mockPrivateResearch(
	input: PrivateResearchInput,
	locale: ResearchLocale
): PrivateResearchOutput {
	const ja = locale === 'ja';
	const signals = input.evidence.filter(
		(item): item is Extract<PrivateResearchEvidence, { kind: 'signal' }> => item.kind === 'signal'
	);
	const factors = signals.map(({ strategyId }) =>
		ja
			? `この分析ランで「${strategyNames[strategyId][1]}」を検出しました。`
			: `${strategyNames[strategyId][0]} was detected in this run.`
	);
	const risks: string[] = [];
	const citations = signals.map(({ id }) => id);
	const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
	const breakdown: string[] = [];
	for (const item of input.evidence) {
		if (item.kind !== 'score' || item.group === 'penalty') continue;
		const [english, japanese] = scoreGroupNames[item.group];
		const amount = numbers.format(item.value);
		breakdown.push(ja ? `${japanese} ${amount}点` : `${english} ${amount}`);
		citations.push(item.id);
	}
	if (breakdown.length > 0) {
		factors.push(
			ja
				? `スコア内訳は ${breakdown.join('、')} でした。`
				: `Score components were ${breakdown.join(', ')}.`
		);
	}
	const volatility = input.evidence.find(
		(item) => item.kind === 'feature' && item.feature === 'atr_pct'
	);
	if (volatility?.kind === 'feature') {
		const amount = numbers.format(volatility.value);
		risks.push(
			ja ? `ATR は終値の ${amount}% でした。` : `ATR measured ${amount}% of the closing price.`
		);
		citations.push(volatility.id);
	}
	const penalty = input.evidence.find((item) => item.kind === 'score' && item.group === 'penalty');
	const hasPenalty = penalty?.kind === 'score' && penalty.value > 0;
	if (hasPenalty) {
		const amount = numbers.format(penalty.value);
		risks.push(
			ja
				? `テクニカルスコアには ${amount} 点の減点があります。`
				: `The technical score includes a ${amount}-point penalty.`
		);
		citations.push(penalty.id);
	}
	const direction =
		input.direction === 'bull' ? (ja ? '強気' : 'bullish') : ja ? '弱気' : 'bearish';
	return validatePrivateResearchOutput(
		{
			summary:
				signals.length > 0
					? ja
						? `公開済みの${direction}シグナルの根拠を整理したモック調査です。`
						: `Offline mock review of the published ${direction} signal.`
					: ja
						? 'このテクニカル評価に結び付くシグナルの根拠が不足しています。'
						: 'There is insufficient signal evidence for this technical review.',
			bullish_factors: input.direction === 'bull' ? factors : [],
			bearish_factors: input.direction === 'bear' ? factors : [],
			risk_factors: risks,
			catalysts: [],
			invalidation_conditions:
				signals.length > 0
					? [
							ja
								? '同じ取引日の公開結果が訂正され、引用したシグナルが取り消された場合は、この評価を見直します。'
								: 'Revisit this review if a correction to the publication for the same trading session withdraws a cited signal.'
						]
					: [],
			evidence_ids: citations,
			assessment: signals.length === 0 ? 'insufficient' : hasPenalty ? 'mixed' : 'supportive'
		},
		input.evidence
	);
}
