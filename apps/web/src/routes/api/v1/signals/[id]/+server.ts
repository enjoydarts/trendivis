import { json } from '@sveltejs/kit';
import { apiError, respond } from '$lib/server/api.ts';

export const GET = respond(async ({ locals, params }) => {
	const detail = await locals.workbench.signal(params.id ?? '');
	return detail ? json(detail) : apiError(404, 'signal_not_found', 'Fixture signal not found');
});
