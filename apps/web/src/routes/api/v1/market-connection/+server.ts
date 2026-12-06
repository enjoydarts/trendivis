import { postMarketConnection } from '$lib/server/market-connection.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, locals, platform, getClientAddress }) =>
	postMarketConnection(request, {
		authOrigin: locals.authOrigin,
		fixtureMode: platform?.env.FIXTURE_MODE,
		clientAddress: getClientAddress(),
		signedIn: Boolean(locals.passkeySession)
	});
