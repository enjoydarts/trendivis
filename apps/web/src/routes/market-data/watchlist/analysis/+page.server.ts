import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { exchangeSessions, isProviderSession } from '@trendivis/providers';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	PRIVATE_RESEARCH_MONTHLY_MAX,
	PrivateResearchWorkspace
} from '$lib/server/v03/private-research.ts';
import { PrivateWatchlistOutcomes } from '$lib/server/v03/private-watchlist-outcomes.ts';
import {
	privateWatchlistLimit,
	WatchlistPreparationError
} from '$lib/server/v03/watchlist-preparation.ts';
import { WatchlistPublicationReader } from '$lib/server/v03/watchlist-publication';
import { PrivateWatchlistSchedule } from '$lib/server/v03/watchlist-schedule.ts';
import { WatchlistAnalysisWorkspace } from '$lib/server/v03/watchlist-workspace.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const keyPattern = /^[a-f0-9]{64}$/;
const instrumentPattern = /^jquants:[A-Z0-9]{4}[0-9]$/;
const rankingPageSize = 25;
const outcomesPageSize = 25;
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

function rankingBound(value: string | null) {
	if (value === null) return null;
	const rank = Number(value);
	if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(rank)) {
		error(400, 'Select a valid ranking page');
	}
	return rank;
}

function outcomeBound(value: string | null) {
	if (value === null) return undefined;
	const separator = value.indexOf('/');
	const instrumentId = value.slice(0, separator);
	const eventId = value.slice(separator + 1);
	if (separator < 0 || !instrumentPattern.test(instrumentId) || !/^[!-~]{1,1024}$/.test(eventId)) {
		error(400, 'Select a valid signal outcome page');
	}
	return { instrumentId, eventId };
}

function selection(url: URL, researchAvailable = true) {
	const preparationId = url.searchParams.get('preparation');
	const runKey = url.searchParams.get('run');
	const date = url.searchParams.get('date') || null;
	const research = researchAvailable ? url.searchParams.get('research') || null : null;
	const researchRun = researchAvailable ? url.searchParams.get('researchRun') || null : null;
	const rankingRun = url.searchParams.get('rankingRun');
	const rankingAfter = rankingBound(url.searchParams.get('rankingAfter'));
	const rankingBefore = rankingBound(url.searchParams.get('rankingBefore'));
	const outcomesAfter = url.searchParams.get('outcomesAfter');
	const outcomesBefore = url.searchParams.get('outcomesBefore');
	const publicationExclusionsAfter = rankingBound(
		url.searchParams.get('publicationExclusionsAfter')
	);
	const exclusionsCursor = url.searchParams.get('exclusionsAfter');
	const exclusionsAfter = exclusionsCursor === null ? null : Number(exclusionsCursor);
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
	if (
		exclusionsCursor !== null &&
		(!preparationId ||
			!/^[1-9][0-9]*$/.test(exclusionsCursor) ||
			!Number.isSafeInteger(exclusionsAfter))
	) {
		error(400, 'Select a valid page of watchlist exclusions');
	}
	if (
		(rankingRun !== null && !keyPattern.test(rankingRun)) ||
		((rankingAfter !== null || rankingBefore !== null || publicationExclusionsAfter !== null) &&
			!rankingRun) ||
		(rankingAfter !== null && rankingBefore !== null)
	) {
		error(400, 'Select a valid ranking page');
	}
	if (
		((outcomesAfter !== null || outcomesBefore !== null) && !rankingRun) ||
		(outcomesAfter !== null && outcomesBefore !== null)
	) {
		error(400, 'Select a valid signal outcome page');
	}
	outcomeBound(outcomesAfter ?? outcomesBefore);
	const filter = url.searchParams.get('direction');
	const direction =
		filter === 'bull' || filter === 'bear' || filter === 'conflict' ? filter : 'all';
	return {
		preparationId,
		runKey,
		direction,
		date,
		research,
		researchRun,
		exclusionsAfter,
		rankingRun,
		rankingAfter,
		rankingBefore,
		publicationExclusionsAfter,
		outcomesAfter,
		outcomesBefore
	} as const;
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

function offlineResearchAvailable(event: Pick<RequestEvent, 'platform'>) {
	const env = event.platform?.env;
	return env?.INSIGHTS_MODE !== 'private';
}

function returnTo(
	url: URL,
	{
		preparationId,
		runKey,
		direction,
		date,
		research,
		researchRun,
		exclusionsAfter,
		rankingRun,
		rankingAfter,
		rankingBefore,
		publicationExclusionsAfter,
		outcomesAfter,
		outcomesBefore
	}: ReturnType<typeof selection>,
	fragment = ''
): never {
	const query = new URLSearchParams();
	if (preparationId) query.set('preparation', preparationId);
	if (runKey) query.set('run', runKey);
	if (direction !== 'all') query.set('direction', direction);
	if (date) query.set('date', date);
	if (research) query.set('research', research);
	if (researchRun) query.set('researchRun', researchRun);
	if (exclusionsAfter !== null) query.set('exclusionsAfter', String(exclusionsAfter));
	if (rankingRun) query.set('rankingRun', rankingRun);
	if (rankingAfter !== null) query.set('rankingAfter', String(rankingAfter));
	if (rankingBefore !== null) query.set('rankingBefore', String(rankingBefore));
	if (publicationExclusionsAfter !== null)
		query.set('publicationExclusionsAfter', String(publicationExclusionsAfter));
	if (outcomesAfter !== null) query.set('outcomesAfter', outcomesAfter);
	if (outcomesBefore !== null) query.set('outcomesBefore', outcomesBefore);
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
	const researchAvailable = offlineResearchAvailable(event);
	const selected = selection(event.url, researchAvailable);
	const workspace = new WatchlistAnalysisWorkspace(env.DB, env.HISTORY);
	const [preparation, publication, scheduled] = await Promise.all([
		selected.preparationId
			? workspace.preparation.getProgress(selected.preparationId)
			: selected.runKey
				? null
				: workspace.preparation.latestProgress(),
		new WatchlistPublicationReader(env.DB, env.HISTORY).open({
			runKey: selected.rankingRun ?? undefined,
			session: selected.date ?? undefined
		}),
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

	if (selected.rankingRun && !publication) error(404, 'Watchlist ranking not found');

	const researchWorkspace = researchAvailable
		? new PrivateResearchWorkspace(env.DB, env.HISTORY)
		: null;
	const outcomesWorkspace = new PrivateWatchlistOutcomes(env.DB, env.HISTORY);
	const visibleRun = publication?.run.runKey ?? null;
	const pinnedRun =
		selected.researchRun && selected.researchRun !== visibleRun ? selected.researchRun : null;
	const locale = event.locals.locale;
	const [[research, archive], outcomes, preparationExclusions, rankingPage, publicationExclusions] =
		await Promise.all([
			researchWorkspace
				? Promise.all([
						researchWorkspace.overview(visibleRun, locale, pinnedRun ? null : selected.research),
						pinnedRun ? researchWorkspace.overview(pinnedRun, locale, selected.research) : null
					]).catch(() => [null, null] as const)
				: Promise.resolve([null, null] as const),
			visibleRun
				? Promise.all([
						outcomesWorkspace.page(visibleRun, {
							after: outcomeBound(selected.outcomesAfter),
							before: outcomeBound(selected.outcomesBefore),
							limit: outcomesPageSize
						}),
						outcomesWorkspace.canAdvance(visibleRun)
					])
						.then(([page, canAdvance]) => ({ ...page, canAdvance }))
						.catch((cause: unknown) => {
							if (cause instanceof AnalysisRequestError && cause.code === 'outcome_cursor') {
								error(400, 'Select a valid signal outcome page');
							}
							return null;
						})
				: null,
			preparation?.excluded
				? workspace.preparation
						.listExclusions(preparation.id, selected.exclusionsAfter ?? undefined)
						.catch(() => error(503, 'Watchlist analysis storage is unavailable'))
				: { items: [], nextAfter: null },
			publication
				? publication
						.rankings({
							direction: selected.direction === 'all' ? null : selected.direction,
							after: selected.rankingAfter ?? undefined,
							before: selected.rankingBefore ?? undefined,
							limit: rankingPageSize
						})
						.catch(() => error(503, 'Watchlist analysis storage is unavailable'))
				: { items: [], previousBefore: null, nextAfter: null },
			publication?.header.excludedCount
				? publication
						.exclusions({ after: selected.publicationExclusionsAfter ?? undefined })
						.catch(() => error(503, 'Watchlist analysis storage is unavailable'))
				: { items: [], nextAfter: null }
		]);
	const researchCandidates = new Set(
		research?.enabled ? publication?.header.researchCandidateIds : []
	);
	const reviewed = new Set(research?.reviewedInstrumentIds);
	const rankings = rankingPage.items.map(
		({ instrument, ranking: { instrument_id, rank, direction, score, grade } }) => ({
			instrumentId: instrument_id,
			instrument,
			rank,
			direction,
			score,
			grade,
			researchEligible: researchCandidates.has(instrument_id),
			reviewed: reviewed.has(instrument_id)
		})
	);

	return {
		selected: { ...selected, preparationId: preparation?.id ?? null, runKey },
		preparation,
		preparationExclusions,
		scheduled,
		limit: privateWatchlistLimit,
		researchAvailable,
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
					benchmark: publication.header.benchmark,
					requested: publication.header.requested,
					included: publication.header.included,
					excludedCount: publication.header.excludedCount,
					exclusions: publicationExclusions,
					previousBefore: rankingPage.previousBefore,
					nextAfter: rankingPage.nextAfter,
					rankings
				}
			: null
	};
};

export const actions = {
	prepare: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
		const body = await event.request.formData().catch(() => null);
		const session = body?.get('session');
		if (!isProviderSession(session)) return fail(400, { error: 'invalid_session' } as const);
		let preparationId: string;
		try {
			({ id: preparationId } = await workspace.preparation.createProgress(
				session,
				new Date().toISOString()
			));
		} catch (cause) {
			if (cause instanceof WatchlistPreparationError) {
				return fail(cause.status, { error: cause.code, session });
			}
			return fail(503, { error: 'unavailable', session } as const);
		}
		returnTo(event.url, { ...selected, preparationId, runKey: null, exclusionsAfter: null });
	},
	advance: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
		if (!selected.preparationId) error(404, 'Watchlist preparation not found');
		const preparation = await workspace.preparation
			.getProgress(selected.preparationId)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		if (!preparation || (selected.runKey && preparation.runKey !== selected.runKey)) {
			error(404, 'Watchlist preparation not found');
		}
		try {
			await workspace.preparation.advanceProgress(preparation.id);
		} catch {
			return fail(503, { error: 'unavailable' } as const);
		}
		returnTo(event.url, selected);
	},
	queue: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
		if (!selected.preparationId) error(404, 'Watchlist preparation not found');
		const preparation = await workspace.preparation
			.getProgress(selected.preparationId)
			.catch(() => error(503, 'Watchlist analysis storage is unavailable'));
		if (!preparation || (selected.runKey && preparation.runKey !== selected.runKey)) {
			error(404, 'Watchlist preparation not found');
		}
		if (preparation.status !== 'ready') return fail(409, { error: 'not_ready' } as const);
		let runKey: string;
		try {
			({ runKey } = await workspace.queue(preparation.id));
		} catch (cause) {
			if (cause instanceof AnalysisRequestError && cause.code === 'private_run_purged') {
				return fail(409, { error: 'private_run_purged' } as const);
			}
			if (cause instanceof AnalysisRequestError && cause.status === 409) {
				return fail(409, { error: 'not_ready' } as const);
			}
			return fail(503, { error: 'unavailable' } as const);
		}
		returnTo(event.url, { ...selected, runKey });
	},
	retry: async (event) => {
		const workspace = workspaceForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
		if (!selected.runKey) error(404, 'Watchlist analysis run not found');
		if (selected.preparationId) {
			const preparation = await workspace.preparation
				.getProgress(selected.preparationId)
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
		const selected = selection(event.url, offlineResearchAvailable(event));
		const body = await event.request.formData().catch(() => null);
		const runKeys = body?.getAll('runKey') ?? [];
		const [runKey] = runKeys;
		if (runKeys.length !== 1 || typeof runKey !== 'string' || !keyPattern.test(runKey)) {
			return fail(400, { outcomesError: 'invalid' } as const);
		}
		if (selected.rankingRun && selected.rankingRun !== runKey) {
			return fail(404, { outcomesError: 'invalid' } as const);
		}
		try {
			await new PrivateWatchlistOutcomes(env.DB, env.HISTORY).advance(runKey);
		} catch (cause) {
			if (cause instanceof AnalysisRequestError && cause.code === 'outcome_publication') {
				return fail(404, { outcomesError: 'invalid' } as const);
			}
			return fail(503, { outcomesError: 'unavailable' } as const);
		}
		returnTo(event.url, { ...selected, rankingRun: runKey }, '#watchlist-outcomes');
	},
	researchSettings: async (event) => {
		if (!offlineResearchAvailable(event)) error(404, 'Offline research is unavailable');
		const env = marketForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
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
		if (!offlineResearchAvailable(event)) error(404, 'Offline research is unavailable');
		const env = marketForAction(event);
		const selected = selection(event.url, offlineResearchAvailable(event));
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
