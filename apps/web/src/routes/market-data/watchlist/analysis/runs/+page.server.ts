import { error, fail, redirect } from '@sveltejs/kit';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { AnalysisRunStatus } from '$lib/server/v03/batch.ts';
import { WatchlistRunJournal } from '$lib/server/v03/watchlist-run-journal.ts';
import { WatchlistAnalysisWorkspace } from '$lib/server/v03/watchlist-workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const runPattern = /^[a-f0-9]{64}$/;
const instrumentPattern = /^[a-zA-Z0-9:._-]{1,250}$/;
const statuses = new Set<string>([
	'queued',
	'active',
	'complete',
	'partial',
	'failed'
] satisfies AnalysisRunStatus[]);

function selection(url: URL) {
	const status = url.searchParams.get('status') ?? 'all';
	const before = url.searchParams.get('before');
	const runKey = url.searchParams.get('run');
	const failureAfter = url.searchParams.get('afterFailure');
	if (
		(status !== 'all' && !statuses.has(status)) ||
		(before !== null &&
			(!/^[1-9]\d{0,15}$/.test(before) || !Number.isSafeInteger(Number(before)))) ||
		(runKey !== null && !runPattern.test(runKey)) ||
		(failureAfter !== null && (!runKey || !instrumentPattern.test(failureAfter)))
	) {
		error(400, 'Select a valid analysis run page');
	}
	return {
		status: status as 'all' | AnalysisRunStatus,
		before: before === null ? null : Number(before),
		runKey,
		failureAfter
	};
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const selected = selection(event.url);
	const reader = new WatchlistRunJournal(env.DB);
	const [journal, detail] = await Promise.all([
		reader.list({
			before: selected.before ?? undefined,
			status: selected.status === 'all' ? undefined : selected.status
		}),
		selected.runKey ? reader.detail(selected.runKey, selected.failureAfter ?? undefined) : null
	]).catch(() => error(503, 'Run history is unavailable'));
	if (selected.runKey && !detail) error(404, 'Watchlist analysis run not found');
	return { locale: event.locals.locale, selected, journal, detail };
};

export const actions = {
	retry: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const selected = selection(event.url);
		const form = await event.request.formData().catch(() => null);
		const keys = form?.getAll('runKey') ?? [];
		const attempts = form?.getAll('expectedAttempt') ?? [];
		const [runKey] = keys;
		const [attempt] = attempts;
		const expectedAttempt =
			typeof attempt === 'string' && /^[1-9]\d{0,15}$/.test(attempt) ? Number(attempt) : NaN;
		if (
			keys.length !== 1 ||
			attempts.length !== 1 ||
			!Number.isSafeInteger(expectedAttempt) ||
			typeof runKey !== 'string' ||
			!runPattern.test(runKey) ||
			(selected.runKey !== null && selected.runKey !== runKey)
		)
			return fail(400, { runError: 'retry_unavailable' } as const);
		try {
			const detail = await new WatchlistRunJournal(env.DB).detail(runKey);
			if (!detail?.canRetry || detail.run.attempts !== expectedAttempt)
				return fail(409, { runError: 'retry_unavailable' } as const);
			const retry = await new WatchlistAnalysisWorkspace(env.DB, env.HISTORY).batch.retry(runKey, {
				expectedAttempt
			});
			if (!retry) return fail(409, { runError: 'retry_unavailable' } as const);
		} catch {
			return fail(503, { runError: 'unavailable' } as const);
		}
		const query = new URLSearchParams({ run: runKey });
		if (selected.status !== 'all') query.set('status', selected.status);
		if (selected.before !== null) query.set('before', String(selected.before));
		redirect(303, `${event.url.pathname}?${query}#run-detail`);
	}
} satisfies Actions;
