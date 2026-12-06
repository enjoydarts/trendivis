import { json } from '@sveltejs/kit';
import { respond } from '$lib/server/api.ts';
import { marketFilter } from '$lib/server/workbench.ts';

export const GET = respond(async ({ locals, url }) =>
	json(await locals.workbench.dashboard(marketFilter(url.searchParams.get('market'))))
);
