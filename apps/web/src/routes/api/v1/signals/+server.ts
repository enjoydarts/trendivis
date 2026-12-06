import { json } from '@sveltejs/kit';
import { respond } from '$lib/server/api.ts';

export const GET = respond(async ({ locals, url }) =>
	json(await locals.workbench.signalList(url.searchParams))
);
