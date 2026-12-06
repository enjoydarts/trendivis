import { error } from '@sveltejs/kit';
import { InvalidCursor } from '$lib/server/workbench.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	try {
		return await locals.workbench.signalList(url.searchParams);
	} catch (cause) {
		if (cause instanceof InvalidCursor) error(400, cause.message);
		throw cause;
	}
};
