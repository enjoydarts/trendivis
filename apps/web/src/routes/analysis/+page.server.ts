import { fail, redirect } from '@sveltejs/kit';
import { parseV03ScreenQuery, V03ScreenValidationError } from '@trendivis/core';
import { FixtureBacktestStore, parseFixtureHoldout } from '$lib/server/v03/backtest.ts';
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

function actionError(error: unknown, holdoutForm: ReturnType<typeof holdoutFields> | null = null) {
	if (error instanceof AnalysisRequestError)
		return fail(error.status, { notice: '', error: error.code, holdoutForm });
	if (error instanceof V03ScreenValidationError || error instanceof SyntaxError)
		return fail(422, { notice: '', error: 'invalid_screen', holdoutForm });
	if (error instanceof FixtureInputError)
		return fail(422, { notice: '', error: 'invalid_fixture_session', holdoutForm });
	throw error;
}

function holdoutFields(form: FormData) {
	const field = (name: string) => {
		const value = form.get(name);
		return typeof value === 'string' ? value.slice(0, 32) : '';
	};
	return {
		validationFrom: field('validationFrom'),
		testFrom: field('testFrom'),
		embargoSessions: field('embargoSessions'),
		scoreThreshold: field('scoreThreshold')
	};
}

function decimalField(value: string) {
	return value === '' ? undefined : /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
}

function keepFixtureAnalysisInDemo(platform: App.Platform | undefined) {
	if (platform?.env.INSIGHTS_MODE === 'private') redirect(303, '/discover');
}

export const load: PageServerLoad = async ({ platform, url }) => {
	keepFixtureAnalysisInDemo(platform);
	const service = workspaceFor(platform);
	const market = url.searchParams.get('market') === 'US' ? 'US' : 'JP';
	const rawSession = url.searchParams.get('session') ?? '';
	const session = /^\d{4}-\d{2}-\d{2}$/.test(rawSession) ? rawSession : '';
	const direction = url.searchParams.get('direction') ?? 'all';
	const screenName = url.searchParams.get('screenName') ?? '';
	const backtestStore = new FixtureBacktestStore(service);
	const reportId = url.searchParams.get('backtestId');
	const requestedReport = reportId && /^[a-f0-9]{64}$/.test(reportId) ? reportId : null;
	const [pinned, runs, usage, savedScreens] = await Promise.all([
		requestedReport ? backtestStore.pinned(requestedReport, market, session || undefined) : null,
		service.batch.listRuns(market, 12),
		service.research.usage(),
		new FixtureScreenStore(service.db).list(market)
	]);
	const published =
		pinned?.publication ?? (await service.batch.getPublished(market, session || undefined));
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

	const backtest = requestedReport
		? (pinned?.backtest ?? null)
		: published
			? await backtestStore.latest(published.run.runKey)
			: null;
	let holdoutBefore = url.searchParams.get('holdoutBefore') ?? undefined;
	const savedHoldouts = published
		? await backtestStore
				.listHoldouts(published.run.runKey, holdoutBefore)
				.catch((error: unknown) => {
					if (!(error instanceof AnalysisRequestError) || error.code !== 'invalid_holdout_cursor')
						throw error;
					holdoutBefore = undefined;
					return backtestStore.listHoldouts(published.run.runKey);
				})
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
		savedHoldouts,
		holdoutBefore,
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
		keepFixtureAnalysisInDemo(platform);
		try {
			const { market, session } = context(await request.formData());
			await workspaceFor(platform).enqueue(market, session);
			return { notice: 'queued', error: null };
		} catch (error) {
			return actionError(error);
		}
	},
	saveScreen: async ({ platform, request }) => {
		keepFixtureAnalysisInDemo(platform);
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
	backtest: async ({ platform, request, url }) => {
		keepFixtureAnalysisInDemo(platform);
		const query = new URLSearchParams(url.searchParams);
		const form = await request.formData();
		const holdoutForm = form.get('holdout') === 'true' ? holdoutFields(form) : null;
		try {
			const { market, session } = context(form);
			const service = workspaceFor(platform);
			const run = await service.requireRun(textField(form.get('runKey'), 'run key', 64));
			if (
				run.status !== 'complete' ||
				!run.publishedAt ||
				run.market !== market ||
				(session && run.sessionDate !== session)
			) {
				return fail(409, { notice: '', error: 'backtest_unavailable', holdoutForm });
			}
			const holdout = holdoutForm
				? parseFixtureHoldout({
						validationFrom: holdoutForm.validationFrom || undefined,
						testFrom: holdoutForm.testFrom || undefined,
						embargoSessions: decimalField(holdoutForm.embargoSessions),
						scoreThreshold: decimalField(holdoutForm.scoreThreshold)
					})
				: undefined;
			const backtest = await new FixtureBacktestStore(service).run(run.runKey, {
				historicalUniverse: Boolean(holdoutForm) || form.get('historicalUniverse') === 'true',
				...(holdoutForm ? { holdout } : {})
			});
			query.delete('/backtest');
			query.set('market', market);
			query.set('session', run.sessionDate);
			query.set('backtestId', backtest.id);
		} catch (error) {
			return actionError(error, holdoutForm);
		}
		redirect(303, `${url.pathname}?${query}#backtest`);
	}
} satisfies Actions;
