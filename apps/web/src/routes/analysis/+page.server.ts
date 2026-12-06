import { fail } from '@sveltejs/kit';
import { parseV03ScreenQuery, V03ScreenValidationError } from '@trendivis/core';
import { FixtureBacktestStore } from '$lib/server/v03/backtest.ts';
import { FixtureInputError } from '$lib/server/v03/fixture.ts';
import { workspaceFor } from '$lib/server/v03/http.ts';
import { FixtureScreenStore, selectV03ScreenInstruments } from '$lib/server/v03/screening.ts';
import { AnalysisRequestError, dateField, marketOf, textField } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const pageSize = 20;

function context(form: FormData) {
	const raw = form.get('session');
	return { market: marketOf(form.get('market')), session: raw ? dateField(raw) : undefined };
}

function actionError(error: unknown) {
	if (error instanceof AnalysisRequestError)
		return fail(error.status, { notice: '', error: error.code });
	if (error instanceof V03ScreenValidationError || error instanceof SyntaxError)
		return fail(422, { notice: '', error: 'invalid_screen' });
	if (error instanceof FixtureInputError)
		return fail(422, { notice: '', error: 'invalid_fixture_session' });
	throw error;
}

export const load: PageServerLoad = async ({ platform, url }) => {
	const service = workspaceFor(platform);
	const market = url.searchParams.get('market') === 'US' ? 'US' : 'JP';
	const rawSession = url.searchParams.get('session') ?? '';
	const session = /^\d{4}-\d{2}-\d{2}$/.test(rawSession) ? rawSession : '';
	const direction = url.searchParams.get('direction') ?? 'all';
	const screenName = url.searchParams.get('screenName') ?? '';
	const [published, runs, usage, savedScreens] = await Promise.all([
		service.batch.getPublished(market, session || undefined),
		service.batch.listRuns(market, 12),
		service.research.usage(),
		new FixtureScreenStore(service.db).list(market)
	]);
	const screenQuery =
		url.searchParams.get('screenQuery') ||
		savedScreens.find(({ name }) => name === screenName)?.query ||
		'';
	let screenError = false;
	let screened: {
		instrument: NonNullable<typeof published>['result']['instruments'][number];
		score: number | null;
		rank: number | null;
	}[] = [];
	const model = published?.result.analysis;
	if (model && screenQuery) {
		try {
			const query = parseV03ScreenQuery(JSON.parse(screenQuery));
			const meta = new Map(
				published.result.instruments.map((instrument) => [instrument.id, instrument])
			);
			screened = selectV03ScreenInstruments(model, query).flatMap((row) => {
				const instrument = meta.get(row.instrument_id);
				return instrument
					? [{ instrument, score: row.candidate?.score ?? null, rank: row.rank }]
					: [];
			});
		} catch (error) {
			if (!(error instanceof V03ScreenValidationError || error instanceof SyntaxError)) throw error;
			screenError = true;
		}
	}
	const matched = new Set(screened.map(({ instrument }) => instrument.id));
	const candidates =
		model?.rankings.filter(
			(candidate) =>
				(direction === 'all' || candidate.direction === direction) &&
				(!screenQuery || screenError || matched.has(candidate.instrument_id))
		) ?? [];
	const pages = Math.max(1, Math.ceil(candidates.length / pageSize));
	const requestedPage = Number(url.searchParams.get('page') ?? 1);
	const page = Number.isFinite(requestedPage)
		? Math.min(pages, Math.max(1, Math.trunc(requestedPage)))
		: 1;
	if (model) model.rankings = candidates.slice((page - 1) * pageSize, page * pageSize);

	const backtest = published
		? await new FixtureBacktestStore(service).latest(published.run.runKey)
		: null;
	const previews = published?.result.notificationPreviews;
	const ready = previews?.filter(({ status }) => status === 'ready').length ?? 0;
	return {
		market,
		session,
		direction,
		published,
		runs,
		usage,
		backtest: backtest?.report ?? null,
		screenQuery,
		screenName,
		savedScreens,
		screened: screened.slice(0, 100),
		screenError,
		page,
		pages,
		total: candidates.length,
		notifications: previews ? { ready, suppressed: previews.length - ready } : null
	};
};

export const actions = {
	enqueue: async ({ platform, request }) => {
		try {
			const { market, session } = context(await request.formData());
			await workspaceFor(platform).enqueue(market, session);
			return { notice: 'queued', error: null };
		} catch (error) {
			return actionError(error);
		}
	},
	saveScreen: async ({ platform, request }) => {
		const form = await request.formData();
		try {
			const market = marketOf(form.get('market'));
			const service = workspaceFor(platform);
			await new FixtureScreenStore(service.db).save(
				market,
				form.get('name'),
				JSON.parse(String(form.get('query')))
			);
			return { notice: 'saved', error: null };
		} catch (error) {
			return actionError(error);
		}
	},
	backtest: async ({ platform, request }) => {
		try {
			const form = await request.formData();
			const { market, session } = context(form);
			const service = workspaceFor(platform);
			const run = await service.requireRun(textField(form.get('runKey'), 'run key', 64));
			if (
				run.status !== 'complete' ||
				!run.publishedAt ||
				run.market !== market ||
				(session && run.sessionDate !== session)
			) {
				return fail(409, { notice: '', error: 'backtest_unavailable' });
			}
			await new FixtureBacktestStore(service).run(run.runKey);
			return { notice: 'backtest_complete', error: null };
		} catch (error) {
			return actionError(error);
		}
	}
} satisfies Actions;
