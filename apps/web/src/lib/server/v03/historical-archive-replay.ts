import type { NormalizedBar } from '@trendivis/contracts';
import {
	finalizeV03HistoricalMarket,
	prepareV03MarketChunk,
	V03_ANALYSIS_CONFIG,
	type V03MarketAnalysis,
	type V03MarketChunk
} from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	validateNormalizedBars
} from '@trendivis/providers';
import type { MarketAnalysisInput } from '../market-analysis-input.ts';
import { sha256 } from './artifacts.ts';
import { OFFLINE_FEATURE_VERSION } from './fixture.ts';
import { utcInstant } from './private-research-report.ts';
import { acceptPrivateFeatures, record } from './workspace.ts';

export interface ArchivedReplayInput {
	frameId: string;
	bytes: Uint8Array;
}

export interface HistoricalArchiveFrame {
	frameId: string;
	inputSha256: string;
	session: string;
	asOf: string;
	previousFrameId: string | null;
	roster: string[];
	analysis: V03MarketAnalysis;
}

export interface ValidatedHistoricalArchiveFrame {
	frameId: string;
	inputSha256: string;
	session: string;
	asOf: string;
	cutoff: string;
	roster: string[];
	wire: MarketAnalysisInput;
}

export interface HistoricalArchiveReplay {
	version: 1;
	market: 'JP';
	universe: 'selected_archived_roster';
	featureVersion: string;
	strategyVersion: string;
	configurationSha256: string;
	frames: HistoricalArchiveFrame[];
}

const requiredSessions = V03_ANALYSIS_CONFIG.warmup_bars + 1;
const frameIdPattern = /^[a-f0-9]{64}$/;
const stockIdPattern = /^jquants:[A-Z0-9]{4}[0-9]$/;
const topixId = 'jquants:TOPIX';
const confirmationDelay = 90 * 60_000;

function invalidFrame(detail: string): never {
	throw new Error(`Invalid archived JP frame: ${detail}`);
}

function validatedSeries(
	bars: unknown,
	id: string,
	basis: 'split_adjusted' | 'raw',
	calendar: readonly { date: string; closes_at: string }[],
	cutoff: string
): NormalizedBar[] {
	if (!Array.isArray(bars) || bars.length !== calendar.length)
		invalidFrame('expected a full aligned price series');

	const rows = bars as NormalizedBar[];
	validateNormalizedBars(rows);
	for (const [index, bar] of rows.entries()) {
		const date = calendar[index];
		const availableAt = utcInstant(bar.available_at);
		const closesAt = utcInstant(date.closes_at);
		if (
			bar.instrument_id !== id ||
			bar.session !== date.date ||
			bar.provider !== 'jquants' ||
			bar.market !== 'JP' ||
			bar.currency !== 'JPY' ||
			bar.adjustment_policy !== basis ||
			(basis === 'split_adjusted' && !bar.quality_flags.includes('verified_price_adjustment')) ||
			bar.quality_flags.includes('unverified_price_adjustment') ||
			!availableAt ||
			!closesAt ||
			availableAt < closesAt ||
			availableAt > cutoff
		)
			invalidFrame('price identity, adjustment or availability does not match the decision');
	}
	return rows;
}

function readArchive(bytes: Uint8Array, now: string) {
	let decoded: unknown;
	try {
		decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
	} catch {
		invalidFrame('expected a valid UTF-8 JSON file');
	}
	const input = record(decoded);
	const { as_of: asOf } = input;
	if (typeof asOf !== 'string') invalidFrame('invalid decision cutoff');
	const cutoff = utcInstant(asOf);
	if (!cutoff || cutoff > now) invalidFrame('invalid decision cutoff');
	if (!Array.isArray(input.calendar) || input.calendar.length !== requiredSessions)
		invalidFrame('expected the complete JP warmup calendar');
	if (
		!Array.isArray(input.instruments) ||
		!input.instruments.length ||
		input.instruments.length > 5
	)
		invalidFrame('expected one to five JP stocks');

	const calendar = input.calendar.map((value: unknown) => {
		const day = record(value);
		if (typeof day.date !== 'string' || typeof day.closes_at !== 'string')
			invalidFrame('invalid calendar session');
		return { date: day.date, closes_at: day.closes_at };
	});
	const { to } = exchangeCalendarCoverage('JP');
	const sessions = exchangeSessions('JP', calendar[0].date, to);
	const day = sessions?.[requiredSessions - 1];
	const nextOpen = utcInstant(sessions?.[requiredSessions]?.opensAt);
	if (
		!day ||
		!nextOpen ||
		calendar.some(
			({ date, closes_at }, index) =>
				date !== sessions[index].date ||
				utcInstant(closes_at) !== utcInstant(sessions[index].closesAt)
		)
	)
		invalidFrame('calendar does not match the exchange schedule');
	const earliest = utcInstant(new Date(Date.parse(day.closesAt) + confirmationDelay).toISOString());
	if (!earliest || cutoff < earliest || cutoff >= nextOpen)
		invalidFrame('cutoff must follow confirmation and precede the next trading open');

	const ids = new Set<string>();
	const instruments = input.instruments.map((value: unknown) => {
		const { id, bars } = record(value);
		if (typeof id !== 'string' || !stockIdPattern.test(id) || ids.has(id))
			invalidFrame('invalid or duplicate stock identifier');
		ids.add(id);
		return { id, bars: validatedSeries(bars, id, 'split_adjusted', calendar, cutoff) };
	});
	const wire: MarketAnalysisInput = {
		as_of: asOf,
		calendar,
		instruments,
		benchmark_bars: validatedSeries(input.benchmark_bars, topixId, 'raw', calendar, cutoff)
	};
	return { wire, session: day.date, cutoff, roster: [...ids].sort() };
}

export async function* readHistoricalArchiveFrames(
	inputs: AsyncIterable<ArchivedReplayInput> | Iterable<ArchivedReplayInput>,
	now: string,
	maxInputBytes = Infinity
): AsyncIterable<ValidatedHistoricalArchiveFrame> {
	const seen = new Set<string>();
	let prior: { session: string; cutoff: string } | undefined;
	for await (const { frameId, bytes } of inputs) {
		if (typeof frameId !== 'string' || !frameIdPattern.test(frameId) || seen.has(frameId))
			invalidFrame('invalid or duplicate frame identifier');
		seen.add(frameId);
		if (!(bytes instanceof Uint8Array)) invalidFrame('expected encoded input bytes');
		if (bytes.byteLength > maxInputBytes) invalidFrame('input exceeds the size limit');
		const source = new Uint8Array(bytes);
		const { wire, session, cutoff, roster } = readArchive(source, now);
		if (prior && (wire.calendar.at(-2)?.date !== prior.session || cutoff <= prior.cutoff))
			invalidFrame('expected the next trading session with a later cutoff');
		prior = { session, cutoff };
		yield {
			frameId,
			inputSha256: await sha256(source),
			session,
			asOf: wire.as_of,
			cutoff,
			roster,
			wire
		};
	}
}

export async function analyzeHistoricalArchiveFrame(
	{ frameId, inputSha256, session, asOf, roster, wire }: ValidatedHistoricalArchiveFrame,
	calculate: (input: MarketAnalysisInput) => Promise<unknown>,
	previous?: { chunk: V03MarketChunk; frameId: string }
): Promise<{ frame: HistoricalArchiveFrame; chunk: V03MarketChunk }> {
	const result = record(await calculate(structuredClone(wire)));
	const { histories, failures } = acceptPrivateFeatures(
		roster.map((id) => ({ id, market: 'JP' })),
		wire,
		result.snapshots,
		record(result.failures)
	);
	if (Object.keys(failures).length)
		throw new Error('Offline feature calculation failed for the archived roster');
	const chunk = prepareV03MarketChunk({
		market: 'JP',
		session,
		asOf,
		sessions: wire.calendar.map(({ date }) => date),
		config: V03_ANALYSIS_CONFIG,
		instruments: wire.instruments.map(({ id, bars }) => ({
			instrument_id: id,
			bars,
			snapshots: histories[id]
		}))
	});
	return {
		frame: {
			frameId,
			inputSha256,
			session,
			asOf,
			previousFrameId: previous?.frameId ?? null,
			roster,
			analysis: finalizeV03HistoricalMarket(chunk, previous?.chunk)
		},
		chunk
	};
}

export async function replayHistoricalArchive(
	inputs: AsyncIterable<ArchivedReplayInput> | Iterable<ArchivedReplayInput>,
	calculate: (input: MarketAnalysisInput) => Promise<unknown>
): Promise<HistoricalArchiveReplay> {
	const now = utcInstant(new Date().toISOString())!;
	const frames: HistoricalArchiveFrame[] = [];
	let previous: { chunk: V03MarketChunk; frameId: string } | undefined;
	for await (const input of readHistoricalArchiveFrames(inputs, now)) {
		const { frame, chunk } = await analyzeHistoricalArchiveFrame(input, calculate, previous);
		frames.push(frame);
		previous = { chunk, frameId: input.frameId };
	}
	if (frames.length < 2) invalidFrame('at least two consecutive frames are required');
	return {
		version: 1,
		market: 'JP',
		universe: 'selected_archived_roster',
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: V03_ANALYSIS_CONFIG.version,
		configurationSha256: await sha256(
			new TextEncoder().encode(JSON.stringify(V03_ANALYSIS_CONFIG))
		),
		frames
	};
}
