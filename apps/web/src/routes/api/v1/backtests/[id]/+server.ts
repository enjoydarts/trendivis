import { json } from '@sveltejs/kit';
import { apiError, respond } from '$lib/server/api.ts';

export const GET = respond(async ({ locals, params }) => {
	const backtest = await locals.workbench.backtest(params.id ?? '');
	return backtest
		? json(backtest)
		: apiError(404, 'backtest_not_found', 'Fixture backtest not found');
});
