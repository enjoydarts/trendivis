import type { Bar, NormalizedBar, Session, SignalEvent } from '@trendivis/contracts';
import {
	evaluateV03Backtest,
	V03_ANALYSIS_CONFIG,
	type V03BacktestReport,
	type V03MarketChunk
} from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	isProviderSession
} from '@trendivis/providers';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import { sha256 } from './artifacts.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import {
	analyzeHistoricalArchiveFrame,
	readHistoricalArchiveFrames,
	type ArchivedReplayInput,
	type ValidatedHistoricalArchiveFrame
} from './historical-archive-replay.ts';
import { utcInstant } from './private-research-report.ts';

export const HISTORICAL_ARCHIVE_OUTCOME_MAX_INPUTS = 126;
export const HISTORICAL_ARCHIVE_OUTCOME_MAX_FILE_BYTES = 8 * 1024 * 1024;
const maxDecisionSessions = 60;
const horizons = [1, 5, 20, 60] as const;
const encoder = new TextEncoder();

export interface HistoricalArchiveOutcomeOptions {
	decisionFrom: string;
	decisionThrough: string;
	labelAsOf: string;
}

type CoreRow = V03BacktestReport['rows'][number];
type FrameReference = Pick<ValidatedHistoricalArchiveFrame, 'frameId' | 'inputSha256' | 'asOf'>;
type ArchivedReason =
	| CoreRow['reason']
	| 'awaiting_sealed_frame'
	| 'sealed_price_path_unavailable'
	| 'tradeability_unverified';

interface ArchiveOutcomeRow extends Omit<CoreRow, 'reason'> {
	reason: ArchivedReason;
	label: FrameReference | null;
}

interface ArchiveDecision {
	event: SignalEvent;
	decisionFrameId: string;
	decisionAsOf: string;
}

export interface HistoricalArchiveOutcomeReplay {
	version: 2;
	mode: 'archived_outcomes';
	market: 'JP';
	universe: 'selected_archived_roster';
	featureVersion: string;
	strategyVersion: string;
	configurationSha256: string;
	calendarSha256: string;
	settings: HistoricalArchiveOutcomeOptions & { costBps: 0; slippageBps: 0 };
	descriptiveStatus: 'not_evaluated';
	frames: (FrameReference & { session: string; roster: string[] })[];
	decisions: ArchiveDecision[];
	rows: ArchiveOutcomeRow[];
	counts: ({ horizon: CoreRow['horizon'] } & Record<CoreRow['status'], number>)[];
}

function validatedOptions(options: HistoricalArchiveOutcomeOptions, now: string) {
	const { decisionFrom, decisionThrough, labelAsOf: label } = options;
	const decisions =
		isProviderSession(decisionFrom) &&
		isProviderSession(decisionThrough) &&
		decisionFrom <= decisionThrough
			? exchangeSessions('JP', decisionFrom, decisionThrough)
			: null;
	if (
		!decisions ||
		decisions[0]?.date !== decisionFrom ||
		decisions.at(-1)?.date !== decisionThrough
	)
		throw new Error('Choose an ordered window of JP trading sessions.');
	if (decisions.length > maxDecisionSessions)
		throw new Error('Choose no more than 60 decision sessions.');
	const labelAsOf = typeof label === 'string' ? utcInstant(label) : null;
	if (!labelAsOf || labelAsOf > now)
		throw new Error('Choose a valid UTC label cutoff that is not in the future.');
	return { options: { decisionFrom, decisionThrough, labelAsOf }, decisions };
}

function validInputCount(inputCount: number, decisionCount: number) {
	if (
		!Number.isSafeInteger(inputCount) ||
		inputCount < decisionCount + 1 ||
		inputCount > HISTORICAL_ARCHIVE_OUTCOME_MAX_INPUTS
	)
		throw new Error('Provide one predecessor and all decision frames, up to 126 files.');
}

export function validateHistoricalArchiveOutcomeOptions(
	input: HistoricalArchiveOutcomeOptions,
	inputCount: number,
	now = Date.now()
): HistoricalArchiveOutcomeOptions {
	const { options, decisions } = validatedOptions(input, utcInstant(new Date(now).toISOString())!);
	validInputCount(inputCount, decisions.length);
	return options;
}

function frameReference({
	frameId,
	inputSha256,
	asOf
}: ValidatedHistoricalArchiveFrame): FrameReference {
	return { frameId, inputSha256, asOf };
}

function barsFromFrame(
	rows: readonly NormalizedBar[],
	holding: readonly Session[],
	from: number
): Bar[] | null {
	const bars: Bar[] = [];
	for (const [index, session] of holding.entries()) {
		const row = rows[from + index];
		if (
			!row ||
			row.session !== session.date ||
			row.open === null ||
			row.high === null ||
			row.low === null ||
			row.close === null
		)
			return null;
		bars.push({
			session: row.session,
			open: row.open,
			high: row.high,
			low: row.low,
			close: row.close,
			volume: row.volume,
			adjustedClose: null,
			basis: row.adjustment_policy,
			availableAt: row.available_at,
			revision: row.revision
		});
	}
	return bars;
}

interface PlannedOutcome {
	event: SignalEvent;
	row: ArchiveOutcomeRow;
	holding: Session[];
	dueAt: string | null;
	hasSealedFrame: boolean;
}

function planOutcome(
	event: SignalEvent,
	frame: ValidatedHistoricalArchiveFrame,
	calendar: Session[]
) {
	const { rows } = evaluateV03Backtest({
		asOf: frame.cutoff,
		calendar,
		benchmark: [],
		observations: [{ event, bars: [] }]
	});
	return rows.map((row): PlannedOutcome => {
		const first = calendar.findIndex(({ date }) => date === row.entrySession);
		const exit = calendar.find(({ date }) => date === row.exitSession);
		return {
			event,
			row: { ...row, label: null },
			holding: first >= 0 && exit ? calendar.slice(first, first + row.horizon) : [],
			dueAt: utcInstant(exit?.closesAt),
			hasSealedFrame: false
		};
	});
}

function tradeabilityUnverified(bar: Bar): boolean {
	return bar.volume === null || (bar.volume > 0 && bar.high === bar.low);
}

function settleFromFrame(
	planned: PlannedOutcome,
	frame: ValidatedHistoricalArchiveFrame,
	calendar: Session[]
) {
	const { event, row, holding, dueAt } = planned;
	if (row.label || row.status !== 'pending' || !dueAt || dueAt > frame.cutoff) return;
	planned.hasSealedFrame = true;
	const from = frame.wire.calendar.findIndex(({ date }) => date === row.entrySession);
	const stock = frame.wire.instruments.find(({ id }) => id === event.instrument_id);
	if (!stock || from < 0) return;
	const bars = barsFromFrame(stock.bars, holding, from);
	const benchmark = barsFromFrame(frame.wire.benchmark_bars ?? [], holding, from);
	if (!bars || !benchmark || holding.length === 0) return;

	const receipt = { label: frameReference(frame), closeToClosePct: null };
	const entry = bars[0];
	const exit = bars.at(-1)!;
	if (tradeabilityUnverified(entry)) {
		planned.row = { ...row, ...receipt, status: 'unfilled', reason: 'tradeability_unverified' };
		return;
	}
	if (entry.volume !== 0 && tradeabilityUnverified(exit)) {
		planned.row = { ...row, ...receipt, status: 'censored', reason: 'tradeability_unverified' };
		return;
	}
	const result = evaluateV03Backtest({
		asOf: frame.cutoff,
		calendar,
		benchmark,
		observations: [{ event, bars }]
	}).rows.find(({ horizon }) => horizon === row.horizon);
	if (!result || result.status === 'pending')
		throw new Error('A sealed archived outcome could not be evaluated.');
	planned.row = { ...result, ...receipt };
}

function finalRow(
	{ row, dueAt, hasSealedFrame }: PlannedOutcome,
	labelAsOf: string
): ArchiveOutcomeRow {
	if (row.label || row.status !== 'pending' || !dueAt || dueAt > labelAsOf) return row;
	return hasSealedFrame
		? { ...row, status: 'missing', reason: 'sealed_price_path_unavailable' }
		: { ...row, reason: 'awaiting_sealed_frame' };
}

export async function evaluateHistoricalArchiveOutcomes(
	inputs: AsyncIterable<ArchivedReplayInput> | Iterable<ArchivedReplayInput>,
	calculate: (input: MarketAnalysisInput) => Promise<unknown>,
	inputOptions: HistoricalArchiveOutcomeOptions
): Promise<HistoricalArchiveOutcomeReplay> {
	const now = utcInstant(new Date().toISOString())!;
	const { options, decisions: requiredDecisions } = validatedOptions(inputOptions, now);
	const { decisionFrom, decisionThrough, labelAsOf } = options;
	const frames: HistoricalArchiveOutcomeReplay['frames'] = [];
	const decisions: ArchiveDecision[] = [];
	const planned: PlannedOutcome[] = [];
	const seenEvents = new Set<string>();
	let calendar: Session[] | undefined;
	let previous: { chunk: V03MarketChunk; frameId: string } | undefined;
	let inputCount = 0;
	let lastDecisionSession: string | undefined;
	for await (const frame of readHistoricalArchiveFrames(
		inputs,
		now,
		HISTORICAL_ARCHIVE_OUTCOME_MAX_FILE_BYTES
	)) {
		if (++inputCount > HISTORICAL_ARCHIVE_OUTCOME_MAX_INPUTS)
			validInputCount(inputCount, requiredDecisions.length);
		if (!calendar) {
			calendar =
				exchangeSessions('JP', frame.wire.calendar[0].date, exchangeCalendarCoverage('JP').to) ??
				undefined;
			const first = calendar?.findIndex(({ date }) => date === decisionFrom) ?? -1;
			if (!calendar || first < 1 || calendar[first - 1].date !== frame.session)
				throw new Error(
					'The first archive frame must be the trading session before the decision window.'
				);
		}
		if (frame.cutoff > labelAsOf) {
			if (frame.session <= decisionThrough)
				throw new Error('The label cutoff must include the entire decision window.');
			continue;
		}
		frames.push({ ...frameReference(frame), session: frame.session, roster: frame.roster });
		if (frame.session <= decisionThrough) {
			const result = await analyzeHistoricalArchiveFrame(frame, calculate, previous);
			previous = { chunk: result.chunk, frameId: frame.frameId };
			if (frame.session >= decisionFrom) lastDecisionSession = frame.session;
			for (const event of result.frame.analysis.events) {
				if (seenEvents.has(event.event_id)) continue;
				seenEvents.add(event.event_id);
				if (frame.session < decisionFrom) continue;
				decisions.push({ event, decisionFrameId: frame.frameId, decisionAsOf: frame.asOf });
				planned.push(...planOutcome(event, frame, calendar));
			}
		} else {
			previous = undefined;
		}
		// A horizon can close while later sessions are still inside the decision window.
		for (const item of planned) settleFromFrame(item, frame, calendar);
	}
	validInputCount(inputCount, requiredDecisions.length);
	if (!calendar || lastDecisionSession !== decisionThrough)
		throw new Error('Provide an archive frame for every decision session.');

	const rows = planned
		.map((item) => finalRow(item, labelAsOf))
		.sort(
			(a, b) =>
				(a.eventId < b.eventId ? -1 : Number(a.eventId > b.eventId)) || a.horizon - b.horizon
		);
	return {
		version: 2,
		mode: 'archived_outcomes',
		market: 'JP',
		universe: 'selected_archived_roster',
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: V03_ANALYSIS_CONFIG.version,
		configurationSha256: await sha256(encoder.encode(JSON.stringify(V03_ANALYSIS_CONFIG))),
		calendarSha256: await sha256(encoder.encode(JSON.stringify(calendar))),
		settings: { ...options, costBps: 0, slippageBps: 0 },
		descriptiveStatus: 'not_evaluated',
		frames,
		decisions: decisions.sort((a, b) =>
			a.event.event_id < b.event.event_id ? -1 : Number(a.event.event_id > b.event.event_id)
		),
		rows,
		counts: horizons.map((horizon) => {
			const counts = { horizon, complete: 0, pending: 0, missing: 0, censored: 0, unfilled: 0 };
			for (const row of rows) if (row.horizon === horizon) counts[row.status]++;
			return counts;
		})
	};
}
