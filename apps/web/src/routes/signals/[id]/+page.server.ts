import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	const detail = await locals.workbench.signal(params.id);
	if (!detail) error(404, 'Fixture signal not found');
	return detail;
};
