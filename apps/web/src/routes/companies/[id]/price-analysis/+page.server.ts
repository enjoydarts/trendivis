import { resolve } from '$app/paths';
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ params, url }) => {
	redirect(308, `${resolve('/companies/[id]', { id: params.id })}${url.search}#price-analysis`);
};
