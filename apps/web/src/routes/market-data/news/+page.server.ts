import { error, fail } from '@sveltejs/kit';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import {
	previewNewsImport,
	storeImportedNews,
	type RelatedNewsItem
} from '$lib/server/insights/renewal-news.ts';
import { renewalContext } from '$lib/server/insights/renewal-store.ts';
import type { Actions, PageServerLoad } from './$types';

function enabled(event: Parameters<typeof requireMarketData>[0]) {
	if (event.platform?.env.RENEWAL_NEWS !== 'enabled') error(404, 'News import is disabled');
	return requireMarketData(event);
}

export const load: PageServerLoad = (event) => {
	enabled(event);
	return {};
};

export const actions: Actions = {
	preview: async (event) => {
		enabled(event);
		const form = await event.request.formData();
		const file = form.get('file');
		if (!(file instanceof File) || !file.size || file.size > 1024 * 1024)
			return fail(400, { error: 'file' });
		try {
			const preview = previewNewsImport(await file.text());
			return {
				preview: JSON.stringify(preview.rows.map(({ index, item }) => ({ index, item }))),
				errors: preview.errors
			};
		} catch (cause) {
			return fail(400, { error: cause instanceof Error ? cause.message : 'invalid' });
		}
	},
	confirm: async (event) => {
		const { env } = enabled(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const form = await event.request.formData();
		const preview = form.get('preview');
		if (typeof preview !== 'string' || new TextEncoder().encode(preview).byteLength > 1024 * 1024)
			return fail(400, { error: 'preview' });
		try {
			const rows: unknown = JSON.parse(preview);
			if (
				!Array.isArray(rows) ||
				rows.length > 500 ||
				rows.some((row) => !row || !Number.isInteger(row.index) || !row.item)
			)
				return fail(400, { error: 'preview' });
			const fresh = previewNewsImport(JSON.stringify(rows.map((row) => row.item)));
			if (fresh.errors.length || fresh.rows.length !== rows.length)
				return fail(400, { error: 'invalid' });
			await storeImportedNews(
				env.DB,
				renewalContext(event).owner,
				fresh.rows.map(({ item }) => item) as RelatedNewsItem[]
			);
			return { imported: fresh.rows.length };
		} catch {
			return fail(400, { error: 'invalid' });
		}
	}
};
