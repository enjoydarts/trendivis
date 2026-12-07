import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => {
	requireMarketData(event);
};
