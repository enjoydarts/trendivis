import type { Instrument, Market, NormalizedBar } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import {
	prepareMarketAnalysisInput,
	supportsEodhdEquity,
	type MarketAnalysisInput,
	type MarketAnalysisPreparation
} from '../market-analysis-input.ts';
import type { MarketImportStore } from '../market-import-store.ts';
import type { MarketSplitAnalysisWindow, MarketSplitStore } from '../market-split-store.ts';
import { utcInstant } from './private-research-report.ts';

interface PrivateAnalysisPayload {
	session: string;
	asOf: string;
	instrument: Instrument;
	wire: MarketAnalysisInput;
	benchmark?: Instrument;
}

export type PrivateAnalysisManifest = PrivateAnalysisPayload &
	(
		| { version: 1; market: 'JP' }
		| {
				version: 2;
				market: 'US';
				splitEvidence: {
					window: MarketSplitAnalysisWindow;
					revision: string;
					observationOrder: number;
					observedAt: string;
					confirmedAt: string;
				};
		  }
	);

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

export function supportsPrivateAnalysis(instrument: Instrument): boolean {
	return (
		supportsEodhdEquity(instrument) ||
		(instrument.market === 'JP' &&
			instrument.currency === 'JPY' &&
			instrument.provider === 'jquants' &&
			(instrument.asset === 'stock' || instrument.asset === 'etf'))
	);
}

function requireEquity(instrument: Instrument, id: string, market = instrument.market): void {
	if (
		instrument.id !== id ||
		instrument.market !== market ||
		!supportsPrivateAnalysis(instrument)
	) {
		throw new PrivateAnalysisInputError(
			422,
			'private_analysis_unsupported_instrument',
			'Choose an imported Japanese J-Quants or US EODHD stock or ETF'
		);
	}
}

function requireIndex(instrument: Instrument, id: string, market: Market): void {
	const valid =
		instrument.id === id &&
		instrument.market === market &&
		instrument.asset === 'index' &&
		(market === 'JP'
			? instrument.currency === 'JPY'
			: instrument.currency === 'USD' &&
				instrument.provider === 'eodhd' &&
				instrument.timezone === 'America/New_York' &&
				(id === 'eodhd:INDX:SOX' || id === 'eodhd:INDX:GSPC'));
	if (!valid)
		throw new PrivateAnalysisInputError(
			422,
			'private_analysis_invalid_benchmark',
			'Choose a supported imported benchmark in the same market and currency'
		);
}

function isConfirmedSeries(
	input: MarketAnalysisInput,
	bars: readonly NormalizedBar[] | undefined,
	session: string,
	cutoff: string
): bars is readonly NormalizedBar[] {
	const observedAt = utcInstant(input.as_of);
	const cutoffAt = utcInstant(cutoff);
	return (
		observedAt !== null &&
		cutoffAt !== null &&
		observedAt <= cutoffAt &&
		input.calendar.at(-1)?.date === session &&
		bars?.length === input.calendar.length &&
		bars.every(({ session, available_at }, index) => {
			const expected = input.calendar[index];
			const availableAt = utcInstant(available_at);
			const closesAt = utcInstant(expected.closes_at);
			return (
				session === expected.date &&
				availableAt !== null &&
				closesAt !== null &&
				availableAt >= closesAt &&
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
	benchmarkId?: string,
	splitStore?: Pick<MarketSplitStore, 'analysisCoverage'>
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
	requireEquity(instrument, instrumentId);
	const prepared = await prepareMarketAnalysisInput(store, instrument, session, asOf, splitStore);
	if (prepared.instrument) requireEquity(prepared.instrument, instrumentId, instrument.market);
	if (
		!prepared.input ||
		prepared.preparation.state !== 'bars_ready' ||
		!isConfirmedSeries(prepared.input, prepared.input.instruments[0]?.bars, session, asOf)
	) {
		throw new PrivateAnalysisInputError(
			409,
			'private_analysis_input_not_ready',
			'Confirmed split-adjusted history is needed for this trading date',
			prepared.input ? undefined : prepared.preparation
		);
	}
	const wire = prepared.input;
	const payload = { session, asOf: wire.as_of, instrument: prepared.instrument, wire };
	let manifest: PrivateAnalysisManifest;
	if (instrument.market === 'JP') {
		manifest = { version: 1, market: 'JP', ...payload };
	} else {
		const coverage = prepared.splitCoverage;
		const observation = coverage?.observation;
		if (!coverage || !observation?.confirmedAt)
			throw new Error('US analysis requires confirmed split evidence');
		manifest = {
			version: 2,
			market: 'US',
			...payload,
			splitEvidence: {
				window: coverage.window,
				revision: observation.revision,
				observationOrder: observation.observationOrder,
				observedAt: observation.observedAt,
				confirmedAt: observation.confirmedAt
			}
		};
	}
	if (!benchmarkId) return manifest;

	const benchmark = await store.getInstrument(benchmarkId);
	if (!benchmark) {
		throw new PrivateAnalysisInputError(
			404,
			'private_analysis_instrument_not_found',
			'Imported benchmark not found'
		);
	}
	requireIndex(benchmark, benchmarkId, instrument.market);
	const comparison = await prepareMarketAnalysisInput(store, benchmark, session, asOf);
	if (comparison.instrument) requireIndex(comparison.instrument, benchmarkId, instrument.market);
	if (
		!comparison.input ||
		comparison.preparation.state !== 'benchmark_ready' ||
		!isConfirmedSeries(comparison.input, comparison.input.benchmark_bars, session, asOf) ||
		comparison.input.calendar.length !== wire.calendar.length ||
		comparison.input.calendar.some(
			({ date, closes_at }, index) =>
				date !== wire.calendar[index].date || closes_at !== wire.calendar[index].closes_at
		) ||
		(instrument.market === 'US' &&
			comparison.input.benchmark_bars.some(
				(bar) => bar.adjustment_policy !== 'raw' || bar.volume !== null
			))
	) {
		throw new PrivateAnalysisInputError(
			409,
			'private_analysis_benchmark_not_ready',
			'Confirmed benchmark history is needed for this trading date',
			comparison.input ? undefined : comparison.preparation
		);
	}
	const stockObserved = utcInstant(wire.as_of);
	const benchmarkObserved = utcInstant(comparison.input.as_of);
	const observedAt =
		stockObserved && benchmarkObserved && benchmarkObserved > stockObserved
			? comparison.input.as_of
			: wire.as_of;
	return {
		...manifest,
		asOf: observedAt,
		wire: { ...wire, as_of: observedAt, benchmark_bars: comparison.input.benchmark_bars },
		benchmark: comparison.instrument
	};
}
