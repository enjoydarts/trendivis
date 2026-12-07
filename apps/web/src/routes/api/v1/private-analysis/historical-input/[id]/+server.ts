import { json } from '@sveltejs/kit';
import { apiError } from '$lib/server/api.ts';
import { HistoricalJpReplay } from '$lib/server/historical-jp-replay.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { env } = requireMarketData(event);
	const { id } = event.params;
	if (!/^[a-f0-9]{64}$/.test(id))
		return apiError(404, 'historical_input_not_found', 'Replay input not found');
	try {
		const input = await new HistoricalJpReplay(env.DB, env.HISTORY).input(id);
		if (!input)
			return apiError(404, 'historical_input_not_ready', 'The replay input is not available');
		return json(input, {
			headers: {
				'cache-control': 'private, no-store',
				'content-disposition': `attachment; filename="jp-replay-${id}.json"`
			}
		});
	} catch {
		return apiError(503, 'historical_input_unavailable', 'Replay storage is unavailable');
	}
};
