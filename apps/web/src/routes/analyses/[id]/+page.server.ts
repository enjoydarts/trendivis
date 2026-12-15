import { resolve } from '$app/paths';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { AiRunDetailData } from '$lib/insights/ai-run-detail.ts';
export const load: PageServerLoad = async ({ fetch, params }) => {
	const response = await fetch('/api/v1/insights/analyses/' + encodeURIComponent(params.id));
	if (!response.ok) error(response.status, '分析を取得できません。');
	const data = (await response.json()) as AiRunDetailData;
	const { kind, subjects, market } = data.context;
	if (kind === 'instrument' && subjects.length === 1 && subjects[0]) {
		const query = new URLSearchParams({ market, analysis: data.id });
		redirect(307, `${resolve('/companies/[id]', { id: subjects[0] })}?${query}#ai-analysis`);
	}
	return data;
};
