import { error, type RequestEvent } from '@sveltejs/kit';
import { MarketImportStore } from './market-import-store.ts';

export function requireMarketData({ locals, platform }: Pick<RequestEvent, 'locals' | 'platform'>) {
	if (!locals.authOrigin || !locals.passkeySession) error(403, 'Passkey sign-in required');
	const env = platform?.env;
	if (!env?.DB || !env.HISTORY) error(503, 'Market data storage is unavailable');
	return { env, store: new MarketImportStore(env.DB, env.HISTORY) };
}
