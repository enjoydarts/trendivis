import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, platform }) => {
	if (platform?.env.INSIGHTS_MODE === 'private') redirect(303, '/discover');
	const detail = await locals.workbench.signal(params.id);
	if (!detail) error(404, 'Fixture signal not found');
	return detail;
};
