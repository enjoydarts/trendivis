import { error } from '@sveltejs/kit';
import { PasskeyStore, PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform }) => {
	const { authOrigin, passkeySession } = locals;
	if (!authOrigin || !passkeySession || !platform?.env.DB)
		error(404, 'Passkey settings are unavailable');
	return {
		credentials: await new PasskeyStore(platform.env.DB, authOrigin).listCredentials(),
		fresh: Date.now() - passkeySession.issuedAt < PASSKEY_FRESH_MAX_AGE * 1000
	};
};
