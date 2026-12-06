import { isLocalMarketConnection } from '$lib/server/market-connection.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, platform, url, getClientAddress }) => {
	const local = isLocalMarketConnection(
		url,
		locals.authOrigin,
		platform?.env.FIXTURE_MODE,
		getClientAddress()
	);
	return { canCheck: local && locals.passkeySession !== null };
};
