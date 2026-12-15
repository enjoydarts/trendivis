import { error, fail, redirect } from '@sveltejs/kit';
import { isMarket, marketFilter } from '$lib/server/workbench.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, platform, url }) => {
	if (platform?.env.INSIGHTS_MODE === 'private' && locals.passkeySession) {
		redirect(307, '/today');
	}
	return locals.workbench.dashboard(marketFilter(url.searchParams.get('market')));
};

export const actions = {
	scan: async ({ request, locals, platform }) => {
		if (platform?.env.INSIGHTS_MODE === 'private') error(404);
		const market = (await request.formData()).get('market');
		if (market !== 'all' && !isMarket(market)) {
			return fail(400, { scanned: false, message: 'Invalid fixture market' });
		}

		if (market === 'all') {
			await Promise.all([locals.workbench.scan('US'), locals.workbench.scan('JP')]);
		} else {
			await locals.workbench.scan(market);
		}
		return { scanned: true };
	}
} satisfies Actions;
