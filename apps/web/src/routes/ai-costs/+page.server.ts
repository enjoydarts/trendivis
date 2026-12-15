import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { readAiCosts } from '$lib/server/ai-market/accounting.ts';
export const load: PageServerLoad = async ({ locals, platform, url }) => {
	if (!locals.passkeySession || platform?.env.INSIGHTS_MODE !== 'private')
		error(401, 'サインインしてください。');
	try {
		return await readAiCosts(platform.env.DB, url.searchParams);
	} catch (cause) {
		if (cause instanceof RangeError) error(400, cause.message);
		error(503, '費用台帳を読み込めません。');
	}
};
