import { error } from '@sveltejs/kit';
import { HistoricalJpUniverse } from '$lib/server/historical-jp-universe.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { PageServerLoad } from './$types';

const japanOffset = 9 * 60 * 60 * 1000;
const localDateTime = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

function japanTime(value: number) {
	return new Date(value + japanOffset).toISOString().slice(0, 19);
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const query = event.url.searchParams;
	const [session] = query.getAll('session');
	const [asOf] = query.getAll('asOf');
	const [after] = query.getAll('after');
	const locale = event.locals.locale;
	if (session === undefined && asOf === undefined && after === undefined) {
		const now = japanTime(Date.now());
		return { locale, session: now.slice(0, 10), asOf: now, result: null };
	}
	if (
		!session ||
		!asOf ||
		!localDateTime.test(asOf) ||
		query.getAll('session').length !== 1 ||
		query.getAll('asOf').length !== 1 ||
		query.getAll('after').length > 1
	) {
		error(400, 'Select a valid trading date and cutoff');
	}
	const cutoff = Date.parse(asOf + '+09:00');
	if (!Number.isFinite(cutoff) || !japanTime(cutoff).startsWith(asOf)) {
		error(400, 'Select a valid trading date and cutoff');
	}
	try {
		const result = await new HistoricalJpUniverse(env.DB).read({
			session,
			asOf: new Date(cutoff).toISOString(),
			after
		});
		return { locale, session, asOf, result };
	} catch (cause) {
		if (cause instanceof AnalysisRequestError && cause.code === 'invalid_historical_universe') {
			error(400, 'Select a valid trading date and cutoff');
		}
		error(503, 'Historical universe storage is unavailable');
	}
};
