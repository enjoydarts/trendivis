import { error, json } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '$lib/server/market-analysis-input.ts';
import { MarketSplitStore } from '$lib/server/market-split-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { env, store } = requireMarketData(event);
	const { id } = event.params;
	const session = event.url.searchParams.get('session');
	if (!isProviderSession(session)) error(400, 'Select an ISO trading date');
	if (id.length > 80 || !/^(jquants|eodhd):/.test(id)) error(404, 'Instrument not found');

	const instrument = await store.getInstrument(id);
	if (!instrument) error(404, 'Instrument not found');

	let result: Awaited<ReturnType<typeof prepareMarketAnalysisInput>>;
	try {
		result = await prepareMarketAnalysisInput(
			store,
			instrument,
			session,
			new Date().toISOString(),
			new MarketSplitStore(env.DB)
		);
	} catch {
		error(503, 'Market data storage is unavailable');
	}

	if (!result.input) return json(result.preparation, { status: 409 });
	return json(result.input, {
		headers: {
			'content-disposition': 'attachment; filename="trendivis-analysis-input-' + session + '.json"'
		}
	});
};
