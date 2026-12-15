import { json } from '@sveltejs/kit';
import { searchOpenRouterModels } from '$lib/server/ai-market/model-catalog.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, platform, url }) => {
	if (platform?.env.INSIGHTS_MODE !== 'private' || !locals.passkeySession || !platform.env.DB)
		return json({ error: 'authentication_required' }, { status: 401 });
	const query = url.searchParams.get('q') ?? '';
	const limit = Number(url.searchParams.get('limit') ?? '40');
	const offset = Number(url.searchParams.get('offset') ?? '0');
	if (
		query.length > 200 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 60 ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > 10_000
	)
		return json({ error: 'invalid_search' }, { status: 400 });
	try {
		return json(await searchOpenRouterModels(platform.env.DB, { query, limit, offset }));
	} catch {
		return json({ error: 'model_catalog_unavailable' }, { status: 503 });
	}
};
