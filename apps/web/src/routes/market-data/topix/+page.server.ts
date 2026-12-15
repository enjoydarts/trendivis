import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import {
	MarketTopixBackfillStore,
	TopixBackfillError
} from '$lib/server/market-topix-backfill-store.ts';
import { marketTopixMode, startTopixPlan } from '$lib/server/market-topix-backfill-runner.ts';
import { getTopixReadiness } from '$lib/server/market-topix-readiness.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

const pageSize = 20;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function access(event: RequestEvent) {
	const { env } = requireMarketData(event);
	const config: unknown = 'MARKET_TOPIX_MODE' in env ? env.MARKET_TOPIX_MODE : null;
	const requested = marketTopixMode(typeof config === 'string' ? config : undefined);
	const mode =
		requested === 'fixture' && (env.INSIGHTS_MODE === 'private' || env.FIXTURE_MODE !== 'enabled')
			? 'disabled'
			: (requested ?? 'disabled');
	return { env, mode, lane: mode === 'fixture' ? 'fixture' : 'live' } as const;
}

function ownerAction(event: RequestEvent) {
	const context = access(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
		error(403, 'Request origin does not match');
	return context;
}

function selectedRun(url: URL) {
	const ids = url.searchParams.getAll('run');
	const [id] = ids;
	if (ids.length > 1 || (id !== undefined && !idPattern.test(id)))
		error(400, 'Select a valid TOPIX collection plan');
	return id;
}

function controlError(cause: unknown) {
	if (cause instanceof TopixBackfillError) return fail(cause.status, { actionError: cause.code });
	return fail(503, { actionError: 'unavailable' } as const);
}

async function fields(request: Request, keys: string[]) {
	const form = await request.formData().catch(() => null);
	if (!form || [...form.keys()].some((key) => !keys.includes(key))) return null;
	const values: Record<string, string> = {};
	for (const key of keys) {
		const entries = form.getAll(key);
		const [value] = entries;
		if (entries.length !== 1 || typeof value !== 'string' || value.length > 64) return null;
		values[key] = value;
	}
	return values;
}

function plannedRunPath(runId?: string) {
	return runId
		? `/market-data/topix?${new URLSearchParams({ run: runId })}#topix-plan`
		: '/market-data/topix#topix-plan';
}

function availableToPlan(
	mode: 'disabled' | 'fixture' | 'live',
	state: Awaited<ReturnType<typeof getTopixReadiness>>['state']
) {
	return (
		state === 'missing_history' ||
		state === 'history_read_limit' ||
		(mode === 'fixture' && state === 'ready')
	);
}

export const load: PageServerLoad = async (event) => {
	const { env, mode, lane } = access(event);
	const id = selectedRun(event.url);
	const rawPage = event.url.searchParams.get('page') ?? '';
	const requested = /^[1-9]\d{0,8}$/.test(rawPage) ? Number(rawPage) : 1;
	const store = new MarketTopixBackfillStore(env.DB);
	const [readiness, selected, current] = await Promise.all([
		getTopixReadiness(env.DB, env.HISTORY, Date.now()),
		id ? store.get(id) : null,
		store.current(lane)
	]).catch(() => error(503, 'TOPIX status is unavailable'));
	if (id && (!selected || selected.mode !== lane)) error(404, 'TOPIX plan not found');
	const run = selected ?? current;
	const pages = Math.max(1, Math.ceil((run?.windowCount ?? 0) / pageSize));
	const page = Math.min(requested, pages);
	const offset = (page - 1) * pageSize;
	const cursor = run?.cursor;
	const [windows, currentWindow] = run
		? await Promise.all([
				store.listWindows(run.runId, { limit: pageSize, offset }),
				cursor !== undefined &&
				cursor < run.windowCount &&
				(cursor < offset || cursor >= offset + pageSize)
					? store.listWindows(run.runId, { limit: 1, offset: cursor })
					: []
			]).catch(() => error(503, 'TOPIX windows are unavailable'))
		: [[], []];
	const activeWindow = currentWindow[0] ?? windows.find((window) => window.ordinal === cursor);
	const canPlan =
		mode !== 'disabled' && readiness.anchor !== null && availableToPlan(mode, readiness.state);
	const hasOpenRun = current?.status === 'paused' || current?.status === 'running';
	const canRetry =
		canPlan &&
		!hasOpenRun &&
		run?.anchor === readiness.anchor &&
		(run.status === 'partial' || run.status === 'failed');
	return {
		mode,
		readiness,
		run,
		windows,
		page,
		pages,
		activeRange: activeWindow ? { from: activeWindow.from, to: activeWindow.to } : null,
		canStart: canPlan && !hasOpenRun && !canRetry,
		canRetry
	};
};

async function plan(event: RequestEvent, retry: boolean) {
	const { env, mode, lane } = ownerAction(event);
	if (mode === 'disabled') return fail(409, { actionError: 'disabled' } as const);
	const submitted = await fields(event.request, retry ? ['anchor', 'runId'] : ['anchor']);
	if (
		!submitted ||
		!isProviderSession(submitted.anchor) ||
		(retry && !idPattern.test(submitted.runId))
	)
		return fail(400, { actionError: 'invalid_form' } as const);
	const now = Date.now();
	let runId: string | undefined;
	try {
		const readiness = await getTopixReadiness(env.DB, env.HISTORY, now);
		if (readiness.anchor !== submitted.anchor || !availableToPlan(mode, readiness.state))
			return fail(409, { actionError: 'stale_readiness' } as const);
		const store = new MarketTopixBackfillStore(env.DB);
		const current = await store.current(lane);
		if (current?.status === 'paused' || current?.status === 'running')
			return fail(409, { actionError: 'backfill_open' } as const);
		if (retry) {
			const saved = await store.get(submitted.runId);
			if (!saved || saved.mode !== lane)
				return fail(404, { actionError: 'plan_not_found' } as const);
			if (
				saved.anchor !== submitted.anchor ||
				(saved.status !== 'partial' && saved.status !== 'failed')
			)
				return fail(409, { actionError: 'invalid_transition' } as const);
		}
		const kind = retry || readiness.state === 'history_read_limit' ? 'repair' : 'bootstrap';
		const saved = await startTopixPlan(env.DB, env.HISTORY, { mode: lane, kind, now });
		runId = saved?.runId;
	} catch (cause) {
		return controlError(cause);
	}
	redirect(303, plannedRunPath(runId));
}

async function transition(event: RequestEvent, operation: 'pause' | 'resume') {
	const { env, mode, lane } = ownerAction(event);
	if (mode === 'disabled') return fail(409, { actionError: 'disabled' } as const);
	const submitted = await fields(event.request, ['runId']);
	const id = selectedRun(event.url);
	if (
		!submitted ||
		!idPattern.test(submitted.runId) ||
		(id !== undefined && id !== submitted.runId)
	)
		return fail(400, { actionError: 'invalid_form' } as const);
	const runId = submitted.runId;
	try {
		const store = new MarketTopixBackfillStore(env.DB);
		const run = await store.get(runId);
		if (!run || run.mode !== lane) return fail(404, { actionError: 'plan_not_found' } as const);
		if (
			(operation === 'pause' ? run.status !== 'running' : run.status !== 'paused') ||
			!(await (operation === 'pause' ? store.pause(runId) : store.resume(runId)))
		)
			return fail(409, { actionError: 'invalid_transition' } as const);
	} catch (cause) {
		return controlError(cause);
	}
	redirect(303, plannedRunPath(runId));
}

export const actions = {
	start: (event) => plan(event, false),
	retry: (event) => plan(event, true),
	pause: (event) => transition(event, 'pause'),
	resume: (event) => transition(event, 'resume')
} satisfies Actions;
