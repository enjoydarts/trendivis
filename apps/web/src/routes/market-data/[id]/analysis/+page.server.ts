import { error, fail, redirect } from '@sveltejs/kit';
import type { Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '$lib/server/market-analysis-input.ts';
import { MarketSplitStore } from '$lib/server/market-split-store.ts';
import type { MarketImportStore } from '$lib/server/market-import-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	PrivateAnalysisInputError,
	supportsPrivateAnalysis
} from '$lib/server/v03/private-input.ts';
import { PrivateAnalysisWorkspace } from '$lib/server/v03/private-workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const runKeyPattern = /^[a-f0-9]{64}$/;
const benchmarkIds = {
	JP: ['jquants:TOPIX'],
	US: ['eodhd:INDX:SOX', 'eodhd:INDX:GSPC']
} as const;

type BenchmarkId = (typeof benchmarkIds)[keyof typeof benchmarkIds][number];

function marketBenchmarkId(instrument: Instrument, value: unknown): value is BenchmarkId {
	return benchmarkIds[instrument.market].some((id) => id === value);
}

function selection(url: URL) {
	const session = url.searchParams.get('session');
	const runKey = url.searchParams.get('run');
	if (session !== null && !isProviderSession(session)) error(400, 'Select an ISO trading date');
	if (runKey !== null && !runKeyPattern.test(runKey)) error(404, 'Analysis run not found');
	return { session, runKey };
}

async function privateInstrument(store: MarketImportStore, id: string) {
	if (id.length > 80 || !/^(jquants|eodhd):/.test(id)) error(404, 'Instrument not found');
	const instrument = await store
		.getInstrument(id)
		.catch(() => error(503, 'Market data storage is unavailable'));
	if (!instrument || instrument.id !== id || !supportsPrivateAnalysis(instrument)) {
		error(404, 'Instrument not found');
	}
	return instrument;
}

async function scopedRun(
	batch: PrivateAnalysisWorkspace['batch'],
	instrument: Instrument,
	session: string | null,
	runKey: string
) {
	const selected = await batch
		.getRun(runKey)
		.catch(() => error(503, 'Analysis storage is unavailable'));
	if (
		!selected ||
		selected.market !== instrument.market ||
		selected.eligibleInstrumentIds.length !== 1 ||
		selected.eligibleInstrumentIds[0] !== instrument.id ||
		(session !== null && session !== selected.sessionDate)
	) {
		error(404, 'Analysis run not found');
	}
	return selected;
}

async function storedBenchmark(store: MarketImportStore, instrument: Instrument, id: BenchmarkId) {
	const index = await store.getInstrument(id);
	return index?.id === id &&
		index.provider === instrument.provider &&
		index.market === instrument.market &&
		index.currency === instrument.currency &&
		index.asset === 'index'
		? id
		: null;
}

async function splitReadiness(
	store: MarketImportStore,
	splits: MarketSplitStore,
	instrument: Instrument,
	session: string,
	asOf: string
) {
	const { preparation, splitCoverage } = await prepareMarketAnalysisInput(
		store,
		instrument,
		session,
		asOf,
		splits
	);
	const candidate = splitCoverage?.observation;
	return {
		preparation,
		window: splitCoverage?.window ?? null,
		observation: candidate
			? {
					observationOrder: candidate.observationOrder,
					observedAt: candidate.observedAt,
					from: candidate.from,
					to: candidate.to,
					confirmedAt: candidate.confirmedAt,
					eventCount: candidate.events.length
				}
			: null
	};
}

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const { id } = event.params;
	const { session, runKey } = selection(event.url);
	const instrument = await privateInstrument(store, id);
	const benchmarkOptions = (
		await Promise.all(
			benchmarkIds[instrument.market].map((indexId) => storedBenchmark(store, instrument, indexId))
		).catch(() => error(503, 'Market data storage is unavailable'))
	).filter((option) => option !== null);
	const requestedBenchmark = event.url.searchParams.get('benchmarkId');
	const benchmarkId =
		marketBenchmarkId(instrument, requestedBenchmark) &&
		benchmarkOptions.includes(requestedBenchmark)
			? requestedBenchmark
			: '';
	if (!runKey) {
		const split =
			instrument.market === 'US' && session
				? await splitReadiness(
						store,
						new MarketSplitStore(env.DB),
						instrument,
						session,
						new Date().toISOString()
					).catch(() => error(503, 'Market data storage is unavailable'))
				: null;
		return {
			instrument,
			benchmarkOptions,
			benchmarkId,
			session: session ?? '',
			split,
			run: null,
			summary: null
		};
	}

	const { batch } = new PrivateAnalysisWorkspace(env.DB, env.HISTORY);
	const selected = await scopedRun(batch, instrument, session, runKey);
	const { status, sessionDate, inputCutoffAt, strategyVersion, retryAfterAt } = selected;
	const run = { runKey, status, inputCutoffAt, strategyVersion, retryAfterAt };
	if (status !== 'complete')
		return {
			instrument,
			benchmarkOptions,
			benchmarkId,
			session: sessionDate,
			split: null,
			run,
			summary: null
		};

	const publication = await batch
		.getResult(runKey)
		.catch(() => error(503, 'Analysis result is unavailable'));
	const result = publication?.result;
	const analysis = result?.analysis.instruments.find(({ instrument_id }) => instrument_id === id);
	if (
		result?.instrument.id !== id ||
		result.analysis.market !== instrument.market ||
		result.analysis.session !== sessionDate ||
		!analysis
	) {
		error(503, 'Analysis result is unavailable');
	}
	const { snapshot, scores, eligibility } = analysis;
	const featureKeys =
		instrument.market === 'US' && result.benchmark
			? (['sma_20', 'rsi_14', 'macd_line', 'relative_strength_20', 'relative_strength_60'] as const)
			: (['sma_20', 'rsi_14', 'macd_line'] as const);
	const features = featureKeys.map((key) => ({
		key,
		value: snapshot?.validity[key] ? (snapshot.features[key] ?? null) : null
	}));
	const scoring =
		eligibility.status === 'eligible'
			? (['bull', 'bear'] as const).map((direction) => ({
					direction,
					score: scores[direction].score,
					grade: scores[direction].grade
				}))
			: null;

	return {
		instrument,
		benchmarkOptions,
		benchmarkId,
		session: sessionDate,
		split: null,
		run,
		summary: {
			features,
			scoring,
			eligibility: eligibility.status,
			exclusionReason: eligibility.reason,
			benchmark: result.benchmark ?? null
		}
	};
};

export const actions = {
	queue: async (event) => {
		const { env, store } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
			error(403, 'Request origin does not match');
		}
		const { id } = event.params;
		const instrument = await privateInstrument(store, id);
		const form = await event.request.formData().catch(() => null);
		const sessions = form?.getAll('session') ?? [];
		const [session] = sessions;
		const benchmarks = form?.getAll('benchmarkId') ?? [];
		const benchmarkId = benchmarks[0] ?? '';
		if (
			benchmarks.length > 1 ||
			(benchmarkId !== '' && !marketBenchmarkId(instrument, benchmarkId))
		) {
			return fail(400, {
				queueError: 'invalidBenchmark',
				session: isProviderSession(session) ? session : undefined
			} as const);
		}
		if (sessions.length !== 1 || !isProviderSession(session))
			return fail(400, { queueError: 'invalidDate', benchmarkId } as const);

		let runKey: string;
		try {
			if (benchmarkId && !(await storedBenchmark(store, instrument, benchmarkId))) {
				return fail(409, { queueError: 'benchmarkNotReady', session, benchmarkId } as const);
			}
			({ runKey } = await new PrivateAnalysisWorkspace(env.DB, env.HISTORY).enqueue(
				id,
				session,
				new Date().toISOString(),
				benchmarkId || undefined
			));
		} catch (cause) {
			if (cause instanceof PrivateAnalysisInputError) {
				if (
					cause.code === 'private_analysis_input_not_ready' ||
					cause.code === 'private_analysis_benchmark_not_ready'
				) {
					return fail(409, {
						queueError:
							cause.code === 'private_analysis_benchmark_not_ready'
								? 'benchmarkNotReady'
								: 'notReady',
						session,
						benchmarkId,
						preparation: cause.preparation
					} as const);
				}
				if (cause.code === 'private_analysis_invalid_benchmark') {
					return fail(400, { queueError: 'invalidBenchmark', session } as const);
				}
				if (cause.status === 404 || cause.code === 'private_analysis_unsupported_instrument') {
					error(404, 'Instrument not found');
				}
			}
			return fail(503, { queueError: 'unavailable', session, benchmarkId } as const);
		}
		redirect(303, `${event.url.pathname}?${new URLSearchParams({ session, run: runKey })}`);
	},
	confirmSplitCoverage: async (event) => {
		const { env, store } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
			error(403, 'Request origin does not match');
		}
		const instrument = await privateInstrument(store, event.params.id);
		if (instrument.market !== 'US') error(404, 'Instrument not found');
		const form = await event.request.formData().catch(() => null);
		const sessions = form?.getAll('session') ?? [];
		const orders = form?.getAll('observationOrder') ?? [];
		const confirmations = form?.getAll('confirmed') ?? [];
		const [session] = sessions;
		const [order] = orders;
		if (
			sessions.length !== 1 ||
			!isProviderSession(session) ||
			orders.length !== 1 ||
			typeof order !== 'string' ||
			!/^[1-9][0-9]{0,15}$/.test(order) ||
			!Number.isSafeInteger(Number(order)) ||
			confirmations.length !== 1 ||
			confirmations[0] !== 'true'
		) {
			return fail(400, { splitError: 'invalid' } as const);
		}
		const { session: chosenSession, runKey } = selection(event.url);
		if (runKey !== null || (chosenSession !== null && chosenSession !== session)) {
			return fail(409, { splitError: 'stale' } as const);
		}
		const asOf = new Date().toISOString();
		const splits = new MarketSplitStore(env.DB);
		try {
			const { preparation, window, observation } = await splitReadiness(
				store,
				splits,
				instrument,
				session,
				asOf
			);
			if (
				(preparation.state !== 'adjustment_unverified' && preparation.state !== 'bars_ready') ||
				!window ||
				observation?.observationOrder !== Number(order) ||
				!(await splits.confirmAnalysisCoverage(instrument.id, window, asOf, Number(order)))
			) {
				return fail(409, { splitError: 'stale' } as const);
			}
		} catch {
			return fail(503, { splitError: 'unavailable' } as const);
		}
		const query = new URLSearchParams({ session });
		const benchmarkId = event.url.searchParams.get('benchmarkId');
		if (marketBenchmarkId(instrument, benchmarkId)) query.set('benchmarkId', benchmarkId);
		redirect(303, `${event.url.pathname}?${query}#split-coverage`);
	},
	retry: async (event) => {
		const { env, store } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
			error(403, 'Request origin does not match');
		}
		const { id } = event.params;
		const { session, runKey } = selection(event.url);
		if (!session) error(400, 'Select an ISO trading date');
		if (!runKey) error(404, 'Analysis run not found');
		const instrument = await privateInstrument(store, id);
		const { batch } = new PrivateAnalysisWorkspace(env.DB, env.HISTORY);
		await scopedRun(batch, instrument, session, runKey);
		await batch.retry(runKey).catch(() => error(503, 'Analysis storage is unavailable'));
		redirect(303, `${event.url.pathname}?${new URLSearchParams({ session, run: runKey })}`);
	}
} satisfies Actions;
