import { json } from '@sveltejs/kit';
import { apiError, respond } from '$lib/server/api.ts';
import { isSessionDate } from '$lib/server/workbench.ts';

export const GET = respond(async ({ locals, params, url }) => {
	const timeframe = url.searchParams.get('timeframe') ?? 'day';
	const from = url.searchParams.get('from') ?? '';
	const to = url.searchParams.get('to') ?? '';
	if (
		(timeframe !== 'day' && timeframe !== 'week' && timeframe !== 'month') ||
		(from && !isSessionDate(from)) ||
		(to && !isSessionDate(to)) ||
		(from && to && from > to)
	) {
		return apiError(
			400,
			'invalid_bars_filter',
			'Expected a valid date range and a day, week or month timeframe'
		);
	}
	const series = await locals.workbench.instrumentBars(params.id ?? '', from, to, timeframe);
	return series
		? json(series)
		: apiError(404, 'instrument_not_found', 'Fixture instrument not found');
});
