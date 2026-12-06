import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { exchangeSessions, isProviderSession } from '@trendivis/providers';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	PRIVATE_RESEARCH_MONTHLY_MAX,
	PrivateResearchWorkspace
} from '$lib/server/v03/private-research.ts';
import { selectPrivateResearchCandidates } from '$lib/server/v03/private-research-report.ts';
import { PrivateWatchlistOutcomes } from '$lib/server/v03/private-watchlist-outcomes.ts';
import {
	privateWatchlistLimit,
	WatchlistPreparationError
} from '$lib/server/v03/watchlist-preparation.ts';
import { PrivateWatchlistSchedule } from '$lib/server/v03/watchlist-schedule.ts';
import { WatchlistAnalysisWorkspace } from '$lib/server/v03/watchlist-workspace.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const keyPattern = /^[a-f0-9]{64}$/;
const instrumentPattern = /^jquants:[A-Z0-9]{4}[0-9]$/;
const researchErrors = [
	'invalid_research',
	'research_disabled',
	'research_candidate',
	'research_publication',
	'research_revision',
	'research_quota',
	'research_monthly_quota'
] as const;
type ResearchError = (typeof researchErrors)[number];

function selection(url: URL) {
	const preparationId = url.searchParams.get('preparation');
	const runKey = url.searchParams.get('run');
	const date = url.searchParams.get('date') || null;
	const research = url.searchParams.get('research') || null;
	const researchRun = url.searchParams.get('researchRun') || null;
	if (
		(preparationId !== null && !keyPattern.test(preparationId)) ||
		(runKey !== null && !keyPattern.test(runKey))
	) {
		error(404, 'Watchlist analysis not found');
	}
	if (date !== null && (!isProviderSession(date) || !exchangeSessions('JP', date, date)?.length)) {
		error(400, 'Select a Japanese trading date');
	}
	if (
		(research && !instrumentPattern.test(research)) ||
		(researchRun && (!research || !keyPattern.test(researchRun)))
	) {
		error(400, 'Select a valid private research report');
	}
	const filter = url.searchParams.get('direction');
	const direction =
		filter === 'bull' || filter === 'bear' || filter === 'conflict' ? filter : 'all';
	return { preparationId, runKey, direction, date, research, researchRun } as const;
}

function marketForAction(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const { env } = requireMarketData(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
		error(403, 'Request origin does not match');
	}
	return env;
}

function workspaceForAction(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const env = marketForAction(event);
	return new WatchlistAnalysisWorkspace(env.DB, env.HISTORY);
}

function returnTo(
	url: URL,
	{ preparationId, runKey, direction, date, research, researchRun }: ReturnType<typeof selection>,
	fragment = ''
): never {
	const query = new URLSearchParams();
	if (preparationId) query.set('preparation', preparationId);
	if (runKey) query.set('run', runKey);
	if (direction !== 'all') query.set('direction', direction);
	if (date) query.set('date', date);
	if (research) query.set('research', research);
	if (researchRun) query.set('researchRun', researchRun);
	redirect(303, `${url.pathname}${query.size ? '?' + query : ''}${fragment}`);
}

function researchFailure(cause: unknown) {
	if (cause instanceof AnalysisRequestError && researchErrors.some((code) => code === cause.code)) {
		return fail(cause.status, { researchError: cause.code as ResearchError });
	}
	return fail(503, { researchError: 'research_unavailable' } as const);
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const selected = selection(event.url);
	const workspace = new WatchlistAnalysisWorkspace(env.DB, env.HISTORY);
	const [preparation, publication, scheduled] = await Promise.all([
		selected.preparationId
			? workspace.preparation.get(selected.preparationId)
			: selected.runKey
				? null
				: workspace.preparation.latest(),
		workspace.batch.getPublished('JP', selected.date ?? undefined),
		new PrivateWatchlistSchedule(env.DB, env.HISTORY).latest()
	]).catch(() => error(503, 'Watchlist analysis storage is unavailable'));

	if (
		selected.preparationId &&
		(!preparation || (selected.runKey && preparation.runKey !== selected.runKey))
	) {
		error(404, 'Watchlist analysis not found');
	}
	const runKey = selected.runKey ?? preparation?.runKey ?? null;
	const run = runKey
		? await workspace.batch
				.getRun(runKey)
				.catch(() => error(503, 'Watchlist analysis storage is unavailable'))
		: null;
	if (runKey && !run) error(404, 'Watchlist analysis not found');

	const instruments = new Map(
		publication?.result.instruments.map((instrument) => [instrument.id, instrument])
	);
	const researchWorkspace = new PrivateResearchWorkspace(env.DB, env.HISTORY);
	const visibleRun = publication?.run.runKey ?? null;
	const pinnedRun =
		selected.researchRun && selected.researchRun !== visibleRun ? selected.researchRun : null;
	const locale = event.locals.locale;
	const [[research, archive], outcomes] = await Promise.all([
		Promise.all([
			researchWorkspace.overview(visibleRun, locale, pinnedRun ? null : selected.research),
			pinnedRun ? researchWorkspace.overview(pinnedRun, locale, selected.research) : null
		]).catch(() => [null, null] as const),
		visibleRun
			? new PrivateWatchlistOutcomes(env.DB, env.HISTORY).list(visibleRun).catch(() => null)
			: []
	]);
	const researchCandidates = new Set(
		publication && research?.enabled
			? selectPrivateResearchCandidates(publication.run, publication.result)
			: []
	);
	const reviewed = new Set(research?.reviewedInstrumentIds);
	const rankings =
		publication?.result.analysis.rankings
			.filter((row) => selected.direction === 'all' || row.direction === selected.direction)
			.map(({ instrument_id, rank, direction, score, grade }) => ({
				instrumentId: instrument_id,
				instrument: instruments.get(instrument_id) ?? null,
				rank,
				direction,
				score,
				grade,
				researchEligible: researchCandidates.has(instrument_id),
				reviewed: reviewed.has(instrument_id)
			})) ?? [];

	return {
		selected: { ...selected, preparationId: preparation?.id ?? null, runKey },
		preparation,
		scheduled,
		limit: privateWatchlistLimit,
		research: research && {
			...research,
			report: pinnedRun ? (archive?.report ?? null) : research.report
		},
		researchMonthlyMax: PRIVATE_RESEARCH_MONTHLY_MAX,
		outcomes,
		run: run
			? {
					runKey: run.runKey,
					session: run.sessionDate,
					status: run.status,
					retryAfterAt: run.retryAfterAt
				}
			: null,
		publication: publication
			? {
					runKey: publication.run.runKey,
					session: publication.run.sessionDate,
					publishedAt: publication.publishedAt,
					stale: publication.stale,
					benchmark: publication.result.benchmark,
					requested: publication.result.requestedInstrumentIds.length,
					included: publication.result.instruments.length,
					exclusions: publication.result.exclusions,
					rankings
				}
			: null
	};
};

export const actions = {
	prepare: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url);
		const body = await event.request.formData().catch(() => null);
		const session = body?.get('session');
		if (!isProviderSession(session)) return fail(400, { error: 'invalid_session' } as const);
		let preparationId: string;
		try {
			({ id: preparationId } = await workspace.preparation.create(
				session,
				new Date().toISOString()
			));
		} catch (cause) {
			if (cause instanceof WatchlistPreparationError) {
				return fail(cause.status, { error: cause.code, session });
			}
			return fail(503, { error: 'unavailable', session } as const);
		}
		returnTo(event.url, { ...selected, preparationId, runKey: null });
	},
	advance: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url);
		if (!selected.preparationId) error(404, 'Watchlist preparation not found');
		const preparation = await workspace.preparation
			.get(selected.preparationId)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		if (!preparation || (selected.runKey && preparation.runKey !== selected.runKey)) {
			error(404, 'Watchlist preparation not found');
		}
		try {
			await workspace.preparation.advance(preparation.id);
		} catch {
			return fail(503, { error: 'unavailable' } as const);
		}
		returnTo(event.url, selected);
	},
	queue: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url);
		if (!selected.preparationId) error(404, 'Watchlist preparation not found');
		const preparation = await workspace.preparation
			.get(selected.preparationId)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		if (!preparation || (selected.runKey && preparation.runKey !== selected.runKey)) {
			error(404, 'Watchlist preparation not found');
		}
		if (preparation.status !== 'ready') return fail(409, { error: 'not_ready' } as const);
		let runKey: string;
		try {
			({ runKey } = await workspace.queue(preparation.id));
		} catch (cause) {
			if (cause instanceof AnalysisRequestError && cause.status === 409) {
				return fail(409, { error: 'not_ready' } as const);
			}
			return fail(503, { error: 'unavailable' } as const);
		}
		returnTo(event.url, { ...selected, runKey });
	},
	retry: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url);
		if (!selected.runKey) error(404, 'Watchlist analysis run not found');
		if (selected.preparationId) {
			const preparation = await workspace.preparation
				.get(selected.preparationId)
				.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
			if (preparation?.runKey !== selected.runKey) error(404, 'Watchlist analysis run not found');
		}
		const run = await workspace.batch
			.getRun(selected.runKey)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		if (!run) error(404, 'Watchlist analysis run not found');
		await workspace.batch
			.retry(run.runKey)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		returnTo(event.url, selected);
	},
	advanceOutcomes: async (event) => {
		const env = marketForAction(event);
		const selected = selection(event.url);
		const body = await event.request.formData().catch(() => null);
		const runKeys = body?.getAll('runKey') ?? [];
		const [runKey] = runKeys;
		if (runKeys.length !== 1 || typeof runKey !== 'string' || !keyPattern.test(runKey)) {
			return fail(400, { outcomesError: 'invalid' } as const);
		}
		try {
			await new PrivateWatchlistOutcomes(env.DB, env.HISTORY).advance(runKey);
		} catch (cause) {
			if (cause instanceof AnalysisRequestError && cause.code === 'outcome_publication') {
				return fail(404, { outcomesError: 'invalid' } as const);
			}
			return fail(503, { outcomesError: 'unavailable' } as const);
		}
		returnTo(event.url, selected, '#watchlist-outcomes');
	},
	researchSettings: async (event) => {
		const env = marketForAction(event);
		const selected = selection(event.url);
		const body = await event.request.formData().catch(() => null);
		const enabled = body?.getAll('enabled') ?? [];
		const limits = body?.getAll('monthlyLimit') ?? [];
		const limit = limits[0] ?? '';
		if (
			!body ||
			enabled.length > 1 ||
			(enabled.length === 1 && enabled[0] !== 'true') ||
			limits.length > 1 ||
			typeof limit !== 'string' ||
			(limit !== '' &&
				(!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > PRIVATE_RESEARCH_MONTHLY_MAX))
		) {
			return fail(400, { researchError: 'invalid_research' } as const);
		}
		try {
			await new PrivateResearchWorkspace(env.DB, env.HISTORY).setEnabled(
				enabled.length === 1,
				limit === '' ? undefined : Number(limit)
			);
		} catch (cause) {
			return researchFailure(cause);
		}
		returnTo(event.url, selected, '#watchlist-research');
	},
	researchReview: async (event) => {
		const env = marketForAction(event);
		const selected = selection(event.url);
		const body = await event.request.formData().catch(() => null);
		const runKeys = body?.getAll('runKey') ?? [];
		const instruments = body?.getAll('instrumentId') ?? [];
		const [runKey] = runKeys;
		const [instrumentId] = instruments;
		if (
			runKeys.length !== 1 ||
			typeof runKey !== 'string' ||
			!keyPattern.test(runKey) ||
			instruments.length !== 1 ||
			typeof instrumentId !== 'string' ||
			!instrumentPattern.test(instrumentId)
		) {
			return fail(400, { researchError: 'invalid_research' } as const);
		}
		try {
			await new PrivateResearchWorkspace(env.DB, env.HISTORY).review(
				runKey,
				instrumentId,
				event.locals.locale
			);
		} catch (cause) {
			return researchFailure(cause);
		}
		returnTo(
			event.url,
			{ ...selected, research: instrumentId, researchRun: runKey },
			'#watchlist-research'
		);
	}
} satisfies Actions;
