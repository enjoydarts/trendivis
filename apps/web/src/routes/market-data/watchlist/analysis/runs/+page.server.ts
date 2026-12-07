import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	PrivateAnalysisRetention,
	type PrivateRetentionTarget
} from '$lib/server/v03/private-retention.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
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
		(runKey !== null && runPattern.exec(runKey)?.[0] !== runKey) ||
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

function retentionFailure(cause: unknown) {
	if (cause instanceof AnalysisRequestError) {
		switch (cause.code) {
			case 'private_retention_confirmation':
			case 'fresh_passkey_required':
			case 'private_retention_changed':
				return fail(cause.status, { retentionError: cause.code } as const);
			case 'private_retention_not_started':
				return fail(cause.status, { retentionError: 'private_retention_changed' } as const);
			case 'private_retention_not_found':
				error(404, 'Private analysis run not found');
		}
	}
	return fail(503, { retentionError: 'unavailable' } as const);
}

async function retentionAction(event: RequestEvent, mode: 'purge' | 'continue') {
	const { env } = requireMarketData(event);
	const session = event.locals.passkeySession;
	const origin = event.locals.authOrigin?.origin;
	if (!session || event.url.origin !== origin || event.request.headers.get('origin') !== origin)
		error(403, 'Request origin does not match');
	const selected = selection(event.url);
	if (!selected.runKey || event.url.searchParams.getAll('run').length !== 1)
		error(404, 'Private analysis run not found');
	const retention = new PrivateAnalysisRetention(env.DB, env.HISTORY);
	const target: PrivateRetentionTarget = { runKey: selected.runKey, scope: 'watchlist' };
	try {
		if (mode === 'purge') {
			const form = await event.request.formData().catch(() => null);
			const hashes = form?.getAll('previewHash') ?? [];
			const confirmations = form?.getAll('confirmation') ?? [];
			const [previewHash] = hashes;
			const [confirmation] = confirmations;
			if (
				hashes.length !== 1 ||
				confirmations.length !== 1 ||
				typeof previewHash !== 'string' ||
				/^[a-f0-9]{64}$/.exec(previewHash)?.[0] !== previewHash ||
				typeof confirmation !== 'string' ||
				confirmation.length > 100
			)
				return fail(400, { retentionError: 'private_retention_confirmation' } as const);
			await retention.begin(target, { previewHash, confirmation }, session);
		} else {
			await retention.advance(target, session);
		}
	} catch (cause) {
		return retentionFailure(cause);
	}
	const query = new URLSearchParams({ run: target.runKey });
	if (selected.status !== 'all') query.set('status', selected.status);
	if (selected.before !== null) query.set('before', String(selected.before));
	redirect(303, `${event.url.pathname}?${query}#run-retention`);
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const selected = selection(event.url);
	const reader = new WatchlistRunJournal(env.DB);
	const [journal, detail, retention] = await Promise.all([
		reader.list({
			before: selected.before ?? undefined,
			status: selected.status === 'all' ? undefined : selected.status
		}),
		selected.runKey ? reader.detail(selected.runKey, selected.failureAfter ?? undefined) : null,
		selected.runKey
			? new PrivateAnalysisRetention(env.DB, env.HISTORY).preview({
					runKey: selected.runKey,
					scope: 'watchlist'
				})
			: null
	]).catch(() => error(503, 'Run history is unavailable'));
	if (selected.runKey && !detail && !retention?.retention)
		error(404, 'Watchlist analysis run not found');
	const issuedAt = event.locals.passkeySession?.issuedAt ?? 0;
	return {
		locale: event.locals.locale,
		selected,
		journal,
		detail: retention?.retention ? null : detail,
		retention,
		retentionFresh: issuedAt >= Date.now() - PASSKEY_FRESH_MAX_AGE * 1000
	};
};

export const actions = {
	purge: (event) => retentionAction(event, 'purge'),
	continueCleanup: (event) => retentionAction(event, 'continue'),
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
			runPattern.exec(runKey)?.[0] !== runKey ||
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
