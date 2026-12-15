import { error, fail, type RequestEvent } from '@sveltejs/kit';
import {
	dailyRecoveryScope,
	dailyScanConfig,
	parseDailyRecoveryTarget
} from '$lib/server/market-daily-dispatch.ts';
import {
	MarketDailyRecoveryStore,
	type DailyRecoveryCursor
} from '$lib/server/market-daily-recovery.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

const pageSize = 50;

function access(event: RequestEvent) {
	const { env } = requireMarketData(event);
	const origin = event.locals.authOrigin?.origin;
	if (event.url.origin !== origin) error(403, 'Use the configured installation URL');
	const config = dailyScanConfig(env.MARKET_SCAN_MODE);
	const scope =
		config &&
		(config.mode !== 'fixture' ||
			(env.INSIGHTS_MODE !== 'private' && env.FIXTURE_MODE === 'enabled'))
			? dailyRecoveryScope(config)
			: null;
	const historyScope = scope ?? { mode: 'live' as const };
	return { env, origin, scope, historyScope };
}

async function readTarget(request: Request) {
	const form = await request.formData().catch(() => null);
	if (!form || [...form.keys()].length !== 2) return null;
	const jobId = form.get('jobId');
	const generation = form.get('generation');
	if (typeof generation !== 'string' || !/^\d{1,16}$/.test(generation)) return null;
	return parseDailyRecoveryTarget({ jobId, generation: Number(generation) });
}

function readCursor(url: URL): DailyRecoveryCursor | undefined {
	const cursors = url.searchParams.getAll('before');
	if (cursors.length === 0) return undefined;
	const cursor = cursors.length === 1 && /^(\d{1,16}):([0-9a-f-]{36}):(\d{1,16})$/.exec(cursors[0]);
	if (!cursor) error(400, 'Invalid daily collection history cursor');
	const [, timestamp, jobId, generation] = cursor;
	const failedAt = Number(timestamp);
	const target = parseDailyRecoveryTarget({ jobId, generation: Number(generation) });
	if (!target || failedAt > 8.64e15) error(400, 'Invalid daily collection history cursor');
	return { ...target, failedAt };
}

function encodeCursor({ failedAt, jobId, generation }: DailyRecoveryCursor) {
	return `${failedAt}:${jobId}:${generation}`;
}

export const load: PageServerLoad = async (event) => {
	const { env, scope, historyScope } = access(event);
	const cursor = readCursor(event.url);
	const store = new MarketDailyRecoveryStore(env.DB);
	const failures = await store.list(historyScope, pageSize + 1, cursor).catch(() => {
		error(503, 'Daily collection history is unavailable');
	});
	return {
		mode: scope?.mode ?? ('disabled' as const),
		provider: scope?.provider,
		before: cursor && encodeCursor(cursor),
		next: failures.length > pageSize ? encodeCursor(failures[pageSize - 1]) : undefined,
		failures: failures
			.slice(0, pageSize)
			.map(({ jobId, generation, sessionDate, provider, mode, kind, state, failedAt }) => ({
				jobId,
				generation,
				sessionDate,
				provider,
				mode,
				kind,
				state,
				failedAt,
				canReplay:
					state === 'ready' &&
					scope?.mode === mode &&
					(scope.provider === undefined || scope.provider === provider)
			}))
	};
};

export const actions = {
	replay: async (event) => {
		const { env, origin, scope } = access(event);
		if (event.request.headers.get('origin') !== origin) error(403, 'Request origin does not match');
		if (!scope) return fail(409, { actionError: 'disabled' } as const);
		readCursor(event.url);

		const target = await readTarget(event.request);
		if (!target) return fail(400, { actionError: 'invalid_form' } as const);

		const store = new MarketDailyRecoveryStore(env.DB);
		let replayed;
		try {
			replayed = await store.replay(target, scope);
		} catch {
			return fail(503, { actionError: 'unavailable' } as const);
		}
		if (!replayed) return fail(409, { actionError: 'not_ready' } as const);

		// The next scheduled run can enqueue the new generation if this send fails.
		try {
			if (env.DAILY_SCANS) {
				await env.DAILY_SCANS.send(replayed);
				return { result: 'queued' } as const;
			}
		} catch {
			return { result: 'scheduled' } as const;
		}
		return { result: 'scheduled' } as const;
	}
} satisfies Actions;
