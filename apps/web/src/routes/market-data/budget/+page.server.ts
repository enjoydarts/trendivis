import { error, fail } from '@sveltejs/kit';
import { MarketBudget, marketBudgetLimits } from '$lib/server/market-budget.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

const providers = ['jquants', 'eodhd'] as const;

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env));
	try {
		return {
			policies: await Promise.all(
				providers.map(async (provider) => {
					const policy = await budget.policy(provider);
					const status = await budget.status(provider);
					return {
						provider,
						configured: policy !== null,
						daily: status.day.limit,
						monthly: status.month.limit
					};
				})
			)
		};
	} catch {
		error(503, 'Market request budget storage is unavailable');
	}
};

function limit(value: FormDataEntryValue | null | undefined) {
	if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

export const actions = {
	default: async (event) => {
		const { env } = requireMarketData(event);
		const form = await event.request.formData().catch(() => null);
		const provider = form?.get('provider');
		const daily = limit(form?.get('daily'));
		const monthly = limit(form?.get('monthly'));
		if ((provider !== 'jquants' && provider !== 'eodhd') || daily === null || monthly === null) {
			return fail(400, { error: 'invalid' } as const);
		}
		try {
			await new MarketBudget(env.DB, marketBudgetLimits(env)).setPolicy(provider, {
				daily,
				monthly
			});
			return { saved: provider } as const;
		} catch {
			return fail(503, { error: 'unavailable' } as const);
		}
	}
} satisfies Actions;
