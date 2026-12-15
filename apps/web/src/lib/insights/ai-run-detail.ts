import type { ChartPoint, MarketContext } from '$lib/server/ai-market/context.ts';

export type AiRunDetailData = {
	id: string;
	status: string;
	error: string | null;
	createdAt: string;
	publishedAt: string | null;
	previous: {
		id: string;
		status: string;
		model: string | null;
		headline: string | null;
		summary: string | null;
	} | null;
	context: MarketContext;
	chart: { id: string; points: ChartPoint[] }[];
	result: {
		headline: { text: string };
		summary: { text: string };
		observations: {
			indicator: string;
			fact: string;
			interpretation: string;
			evidence_keys: string[];
		}[];
		limitations: string[];
	} | null;
	calls: {
		provider: string;
		model: string;
		purpose: string;
		status: string;
		cost_pico: number | null;
		cost_basis: string;
		requested_at: string;
	}[];
};
