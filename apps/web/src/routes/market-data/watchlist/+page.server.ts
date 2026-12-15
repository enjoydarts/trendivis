import { error, fail } from '@sveltejs/kit';
import { MarketDailyScanStore } from '$lib/server/market-daily-scans.ts';
import { MarketWatchlistStore, marketWatchlistInputLength } from '$lib/server/market-watchlist.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	try {
		const [entries, scans] = await Promise.all([
			new MarketWatchlistStore(env.DB).list(),
			new MarketDailyScanStore(env.DB).listRecent({
				limit: 10,
				mode: env.INSIGHTS_MODE === 'private' ? 'live' : undefined
			})
		]);
		return {
			entries,
			scans: scans.map(({ id, mode, provider, sessionDate, status }) => ({
				id,
				mode,
				provider,
				sessionDate,
				status
			})),
			inputLength: marketWatchlistInputLength
		};
	} catch {
		error(503, 'Watchlist storage is unavailable');
	}
};

export const actions = {
	add: async (event) => {
		const { env } = requireMarketData(event);
		const form = await event.request.formData().catch(() => null);
		if (!form) return fail(400, { error: 'invalid_symbols' } as const);
		const provider = form.get('provider');
		const input = form.get('symbols');
		const values = {
			provider: provider === 'eodhd' ? 'eodhd' : 'jquants',
			symbols: typeof input === 'string' ? input.slice(0, marketWatchlistInputLength) : ''
		};
		try {
			const added = await new MarketWatchlistStore(env.DB).add(provider, input);
			if (added === null) return fail(400, { error: 'invalid_symbols', values } as const);
			return { added, values: { provider: values.provider, symbols: '' } };
		} catch {
			return fail(503, { error: 'unavailable', values } as const);
		}
	},
	update: async (event) => {
		const { env } = requireMarketData(event);
		const form = await event.request.formData().catch(() => null);
		const operation = form?.get('operation');
		if (!form || (operation !== 'pause' && operation !== 'resume' && operation !== 'remove')) {
			return fail(400, { error: 'invalid_action' } as const);
		}
		const provider = form.get('provider');
		const symbol = form.get('symbol');
		const store = new MarketWatchlistStore(env.DB);
		try {
			const found =
				operation === 'remove'
					? await store.remove(provider, symbol)
					: await store.setEnabled(provider, symbol, operation === 'resume');
			if (!found) return fail(404, { error: 'missing' } as const);
			return { operation } as const;
		} catch {
			return fail(503, { error: 'unavailable' } as const);
		}
	}
} satisfies Actions;
