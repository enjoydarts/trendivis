import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { PRIVATE_ALERT_DAILY_LIMIT_MAX } from '$lib/server/v03/private-watchlist-alert-store.ts';
import { PrivateWatchlistAlerts } from '$lib/server/v03/private-watchlist-alerts.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

function alertsForAction(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const { env } = requireMarketData(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
		error(403, 'Request origin does not match');
	}
	return new PrivateWatchlistAlerts(env.DB, env.HISTORY);
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const cursor = event.url.searchParams.get('cursor');
	const maximumDailyLimit = PRIVATE_ALERT_DAILY_LIMIT_MAX;
	try {
		const journal = await new PrivateWatchlistAlerts(env.DB, env.HISTORY).overview(cursor);
		return { journal, cursor, maximumDailyLimit, loadError: null };
	} catch (cause) {
		const loadError =
			cause instanceof AnalysisRequestError && cause.code === 'alert_cursor'
				? ('invalid_cursor' as const)
				: ('unavailable' as const);
		return { journal: null, cursor, maximumDailyLimit, loadError };
	}
};

export const actions = {
	settings: async (event) => {
		const alerts = alertsForAction(event);
		const form = await event.request.formData().catch(() => null);
		const enabled = form?.getAll('enabled') ?? [];
		const limits = form?.getAll('dailyLimit') ?? [];
		const [limit] = limits;
		if (
			!form ||
			enabled.length > 1 ||
			(enabled.length === 1 && enabled[0] !== 'true') ||
			limits.length > 1 ||
			(limit !== undefined &&
				(typeof limit !== 'string' ||
					!/^[1-9][0-9]?$/.test(limit) ||
					Number(limit) > PRIVATE_ALERT_DAILY_LIMIT_MAX))
		) {
			return fail(400, { settingsError: 'invalid_settings' } as const);
		}
		try {
			await alerts.setEnabled(
				enabled.length === 1,
				limit === undefined ? undefined : Number(limit)
			);
			return { settingsNotice: 'saved' } as const;
		} catch (cause) {
			return cause instanceof AnalysisRequestError && cause.code === 'alert_settings'
				? fail(cause.status, { settingsError: 'invalid_settings' } as const)
				: fail(503, { settingsError: 'unavailable' } as const);
		}
	},
	advance: async (event) => {
		const alerts = alertsForAction(event);
		try {
			return { journalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { journalError: 'unavailable' } as const);
		}
	}
} satisfies Actions;
