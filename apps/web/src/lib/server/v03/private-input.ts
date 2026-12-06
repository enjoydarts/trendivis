import type { Instrument, NormalizedBar } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import {
	prepareMarketAnalysisInput,
	type MarketAnalysisInput,
	type MarketAnalysisPreparation
} from '../market-analysis-input.ts';
import type { MarketImportStore } from '../market-import-store.ts';

export interface PrivateAnalysisManifest {
	version: 1;
	market: 'JP';
	session: string;
	asOf: string;
	instrument: Instrument;
	wire: MarketAnalysisInput;
	benchmark?: Instrument;
}

type PrivateAnalysisInputErrorCode =
	| 'private_analysis_invalid_request'
	| 'private_analysis_instrument_not_found'
	| 'private_analysis_unsupported_instrument'
	| 'private_analysis_invalid_benchmark'
	| 'private_analysis_input_not_ready'
	| 'private_analysis_benchmark_not_ready';

export class PrivateAnalysisInputError extends Error {
	readonly status: 400 | 404 | 409 | 422;
	readonly code: PrivateAnalysisInputErrorCode;
	readonly preparation?: MarketAnalysisPreparation;

	constructor(
		status: PrivateAnalysisInputError['status'],
		code: PrivateAnalysisInputErrorCode,
		message: string,
		preparation?: MarketAnalysisPreparation
	) {
		super(message);
		this.status = status;
		this.code = code;
		this.preparation = preparation;
	}
}

type PrivateHistoryStore = Pick<MarketImportStore, 'getInstrument' | 'historyAt'>;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;

function isJpyInstrument(instrument: Instrument, id: string): boolean {
	return instrument.id === id && instrument.market === 'JP' && instrument.currency === 'JPY';
}

function requireJapaneseEquity(instrument: Instrument, id: string): void {
	if (
		!isJpyInstrument(instrument, id) ||
		instrument.provider !== 'jquants' ||
		(instrument.asset !== 'stock' && instrument.asset !== 'etf')
	) {
		throw new PrivateAnalysisInputError(
			422,
			'private_analysis_unsupported_instrument',
			'Choose an imported J-Quants stock or ETF in JPY'
		);
	}
}

function requireJapaneseIndex(instrument: Instrument, id: string): void {
	if (!isJpyInstrument(instrument, id) || instrument.asset !== 'index') {
		throw new PrivateAnalysisInputError(
			422,
			'private_analysis_invalid_benchmark',
			'Choose an imported Japanese index in JPY for the benchmark'
		);
	}
}

function isConfirmedSeries(
	input: MarketAnalysisInput,
	bars: readonly NormalizedBar[] | undefined,
	session: string,
	cutoff: number
): bars is readonly NormalizedBar[] {
	const observedAt = Date.parse(input.as_of);
	return (
		observedAt <= cutoff &&
		input.calendar.at(-1)?.date === session &&
		bars?.length === input.calendar.length &&
		bars.every(({ session, available_at }, index) => {
			const expected = input.calendar[index];
			const availableAt = Date.parse(available_at);
			return (
				session === expected.date &&
				availableAt >= Date.parse(expected.closes_at) &&
				availableAt <= observedAt
			);
		})
	);
}

export async function buildPrivateAnalysisManifest(
	store: PrivateHistoryStore,
	instrumentId: string,
	session: string,
	asOf: string,
	benchmarkId?: string
): Promise<PrivateAnalysisManifest> {
	const cutoff = Date.parse(asOf);
	if (
		!isProviderSession(session) ||
		!Number.isFinite(cutoff) ||
		!utcTimestamp.test(asOf) ||
		!isProviderSession(asOf.slice(0, 10)) ||
		!instrumentId ||
		instrumentId.length > 80 ||
		(benchmarkId !== undefined && (!benchmarkId || benchmarkId.length > 80))
	) {
		throw new PrivateAnalysisInputError(
			400,
			'private_analysis_invalid_request',
			'Choose an instrument, trading date and UTC cutoff'
		);
	}

	const instrument = await store.getInstrument(instrumentId);
	if (!instrument) {
		throw new PrivateAnalysisInputError(
			404,
			'private_analysis_instrument_not_found',
			'Imported instrument not found'
		);
	}
	requireJapaneseEquity(instrument, instrumentId);
	const prepared = await prepareMarketAnalysisInput(store, instrument, session, asOf);
	if (prepared.instrument) requireJapaneseEquity(prepared.instrument, instrumentId);
	if (
		!prepared.input ||
		prepared.preparation.state !== 'bars_ready' ||
		!isConfirmedSeries(prepared.input, prepared.input.instruments[0]?.bars, session, cutoff)
	) {
		throw new PrivateAnalysisInputError(
			409,
			'private_analysis_input_not_ready',
			'Confirmed split-adjusted history is needed for this trading date',
			prepared.input ? undefined : prepared.preparation
		);
	}
	const wire = prepared.input;
	const manifest: PrivateAnalysisManifest = {
		version: 1,
		market: 'JP',
		session,
		asOf: wire.as_of,
		instrument: prepared.instrument,
		wire
	};
	if (!benchmarkId) return manifest;

	const benchmark = await store.getInstrument(benchmarkId);
	if (!benchmark) {
		throw new PrivateAnalysisInputError(
			404,
			'private_analysis_instrument_not_found',
			'Imported benchmark not found'
		);
	}
	requireJapaneseIndex(benchmark, benchmarkId);
	const comparison = await prepareMarketAnalysisInput(store, benchmark, session, asOf);
	if (comparison.instrument) requireJapaneseIndex(comparison.instrument, benchmarkId);
	if (
		!comparison.input ||
		comparison.preparation.state !== 'benchmark_ready' ||
		!isConfirmedSeries(comparison.input, comparison.input.benchmark_bars, session, cutoff)
	) {
		throw new PrivateAnalysisInputError(
			409,
			'private_analysis_benchmark_not_ready',
			'Confirmed benchmark history is needed for this trading date',
			comparison.input ? undefined : comparison.preparation
		);
	}
	const observedAt =
		Date.parse(comparison.input.as_of) > Date.parse(wire.as_of)
			? comparison.input.as_of
			: wire.as_of;
	return {
		...manifest,
		asOf: observedAt,
		wire: { ...wire, as_of: observedAt, benchmark_bars: comparison.input.benchmark_bars },
		benchmark: comparison.instrument
	};
}
