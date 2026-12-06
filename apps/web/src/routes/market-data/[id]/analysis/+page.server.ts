import { error, fail, redirect } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import type { MarketImportStore } from '$lib/server/market-import-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { PrivateAnalysisInputError } from '$lib/server/v03/private-input.ts';
import { PrivateAnalysisWorkspace } from '$lib/server/v03/private-workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const runKeyPattern = /^[a-f0-9]{64}$/;
const topixId = 'jquants:TOPIX';

function selection(url: URL) {
	const session = url.searchParams.get('session');
	const runKey = url.searchParams.get('run');
	if (session !== null && !isProviderSession(session)) error(400, 'Select an ISO trading date');
	if (runKey !== null && !runKeyPattern.test(runKey)) error(404, 'Analysis run not found');
	return { session, runKey };
}

async function privateInstrument(store: MarketImportStore, id: string) {
	if (id.length > 80 || !id.startsWith('jquants:')) error(404, 'Instrument not found');
	const instrument = await store
		.getInstrument(id)
		.catch(() => error(503, 'Market data storage is unavailable'));
	if (
		instrument?.market !== 'JP' ||
		instrument.provider !== 'jquants' ||
		instrument.currency !== 'JPY' ||
		(instrument.asset !== 'stock' && instrument.asset !== 'etf')
	) {
		error(404, 'Instrument not found');
	}
	return instrument;
}

async function scopedRun(
	batch: PrivateAnalysisWorkspace['batch'],
	id: string,
	session: string | null,
	runKey: string
) {
	const selected = await batch
		.getRun(runKey)
		.catch(() => error(503, 'Analysis storage is unavailable'));
	if (
		!selected ||
		selected.market !== 'JP' ||
		selected.eligibleInstrumentIds.length !== 1 ||
		selected.eligibleInstrumentIds[0] !== id ||
		(session !== null && session !== selected.sessionDate)
	) {
		error(404, 'Analysis run not found');
	}
	return selected;
}

async function topixBenchmark(store: MarketImportStore) {
	const index = await store.getInstrument(topixId);
	return index?.id === topixId &&
		index.market === 'JP' &&
		index.currency === 'JPY' &&
		index.asset === 'index'
		? topixId
		: null;
}

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const { id } = event.params;
	const { session, runKey } = selection(event.url);
	const [instrument, benchmarkOption] = await Promise.all([
		privateInstrument(store, id),
		topixBenchmark(store).catch(() => error(503, 'Market data storage is unavailable'))
	]);
	if (!runKey)
		return { instrument, benchmarkOption, session: session ?? '', run: null, summary: null };

	const { batch } = new PrivateAnalysisWorkspace(env.DB, env.HISTORY);
	const selected = await scopedRun(batch, id, session, runKey);
	const { status, sessionDate, inputCutoffAt, strategyVersion, retryAfterAt } = selected;
	const run = { runKey, status, inputCutoffAt, strategyVersion, retryAfterAt };
	if (status !== 'complete')
		return { instrument, benchmarkOption, session: sessionDate, run, summary: null };

	const publication = await batch
		.getResult(runKey)
		.catch(() => error(503, 'Analysis result is unavailable'));
	const result = publication?.result;
	const analysis = result?.analysis.instruments.find(({ instrument_id }) => instrument_id === id);
	if (result?.instrument.id !== id || result.analysis.session !== sessionDate || !analysis) {
		error(503, 'Analysis result is unavailable');
	}
	const { snapshot, scores, eligibility } = analysis;
	const features = (['sma_20', 'rsi_14', 'macd_line'] as const).map((key) => ({
		key,
		value: snapshot?.validity[key] ? (snapshot.features[key] ?? null) : null
	}));
	const scoring = (['bull', 'bear'] as const).map((direction) => ({
		direction,
		score: scores[direction].score,
		grade: scores[direction].grade
	}));

	return {
		instrument,
		benchmarkOption,
		session: sessionDate,
		run,
		summary: {
			features,
			scoring,
			eligibility: eligibility.status,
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
		if (id.length > 80 || !id.startsWith('jquants:')) error(404, 'Instrument not found');
		const form = await event.request.formData().catch(() => null);
		const session = form?.get('session');
		const benchmarks = form?.getAll('benchmarkId') ?? [];
		const benchmarkId = benchmarks[0] ?? '';
		if (benchmarks.length > 1 || (benchmarkId !== '' && benchmarkId !== topixId)) {
			return fail(400, {
				queueError: 'invalidBenchmark',
				session: isProviderSession(session) ? session : undefined
			} as const);
		}
		if (!isProviderSession(session))
			return fail(400, { queueError: 'invalidDate', benchmarkId } as const);

		let runKey: string;
		try {
			if (benchmarkId && !(await topixBenchmark(store))) {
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
				if (cause.status === 404 || cause.code === 'private_analysis_unsupported_instrument') {
					error(404, 'Instrument not found');
				}
			}
			return fail(503, { queueError: 'unavailable', session, benchmarkId } as const);
		}
		redirect(303, `${event.url.pathname}?${new URLSearchParams({ session, run: runKey })}`);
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
		await privateInstrument(store, id);
		const { batch } = new PrivateAnalysisWorkspace(env.DB, env.HISTORY);
		await scopedRun(batch, id, session, runKey);
		await batch.retry(runKey).catch(() => error(503, 'Analysis storage is unavailable'));
		redirect(303, `${event.url.pathname}?${new URLSearchParams({ session, run: runKey })}`);
	}
} satisfies Actions;
