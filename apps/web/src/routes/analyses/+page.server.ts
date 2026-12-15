import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async (event) => {
	const response = await event.fetch('/api/v1/insights/analyses' + event.url.search);
	if (!response.ok) error(response.status, '分析履歴を取得できません。');
	const payload = (await response.json()) as {
		items: {
			id: string;
			status: string;
			error_code: string | null;
			requested_at: string;
			kind: string;
			subject: string;
			market: string;
			session: string;
			provider: string | null;
			model: string | null;
			headline: string | null;
			cost_pico: number | null;
			unknown_calls: number;
		}[];
		nextCursor: string | null;
	};
	const params = new URLSearchParams(event.url.searchParams);
	if (payload.nextCursor) params.set('cursor', payload.nextCursor);
	return {
		...payload,
		next: payload.nextCursor ? params.toString() : null,
		filters: Object.fromEntries(event.url.searchParams)
	};
};
