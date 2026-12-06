import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { exchangeSessions, isProviderSession } from '@trendivis/providers';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	privateWatchlistLimit,
	WatchlistPreparationError
} from '$lib/server/v03/watchlist-preparation.ts';
import { PrivateWatchlistSchedule } from '$lib/server/v03/watchlist-schedule.ts';
import { WatchlistAnalysisWorkspace } from '$lib/server/v03/watchlist-workspace.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const keyPattern = /^[a-f0-9]{64}$/;

function selection(url: URL) {
	const preparationId = url.searchParams.get('preparation');
	const runKey = url.searchParams.get('run');
	const date = url.searchParams.get('date') || null;
	if (
		(preparationId !== null && !keyPattern.test(preparationId)) ||
		(runKey !== null && !keyPattern.test(runKey))
	) {
		error(404, 'Watchlist analysis not found');
	}
	if (date !== null && (!isProviderSession(date) || !exchangeSessions('JP', date, date)?.length)) {
		error(400, 'Select a Japanese trading date');
	}
	const filter = url.searchParams.get('direction');
	const direction =
		filter === 'bull' || filter === 'bear' || filter === 'conflict' ? filter : 'all';
	return { preparationId, runKey, direction, date } as const;
}

function workspaceForAction(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const { env } = requireMarketData(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
		error(403, 'Request origin does not match');
	}
	return new WatchlistAnalysisWorkspace(env.DB, env.HISTORY);
}

function returnTo(
	url: URL,
	{ preparationId, runKey, direction, date }: ReturnType<typeof selection>
): never {
	const query = new URLSearchParams();
	if (preparationId) query.set('preparation', preparationId);
	if (runKey) query.set('run', runKey);
	if (direction !== 'all') query.set('direction', direction);
	if (date) query.set('date', date);
	redirect(303, query.size ? `${url.pathname}?${query}` : url.pathname);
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
	const rankings =
		publication?.result.analysis.rankings
			.filter((row) => selected.direction === 'all' || row.direction === selected.direction)
			.map(({ instrument_id, rank, direction, score, grade }) => ({
				instrumentId: instrument_id,
				instrument: instruments.get(instrument_id) ?? null,
				rank,
				direction,
				score,
				grade
			})) ?? [];

	return {
		selected: { ...selected, preparationId: preparation?.id ?? null, runKey },
		preparation,
		scheduled,
		limit: privateWatchlistLimit,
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
	}
} satisfies Actions;
