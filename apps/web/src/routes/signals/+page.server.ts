import { error, redirect } from '@sveltejs/kit';
import { InvalidCursor } from '$lib/server/workbench.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform, url }) => {
	if (platform?.env.INSIGHTS_MODE === 'private') redirect(303, '/discover');
	try {
		return await locals.workbench.signalList(url.searchParams);
	} catch (cause) {
		if (cause instanceof InvalidCursor) error(400, cause.message);
		throw cause;
	}
};
