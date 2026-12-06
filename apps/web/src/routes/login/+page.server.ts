import { error, redirect } from '@sveltejs/kit';
import { hasSetupKey, privateAnalysisPageTarget } from '$lib/server/auth.ts';
import { PasskeyStore } from '$lib/server/passkeys.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform, url }) => {
	const { authOrigin, passkeySession } = locals;
	if (!authOrigin || !platform?.env.DB) error(404, 'Sign-in is unavailable');
	const returnTo = privateAnalysisPageTarget(url.searchParams.get('returnTo'));
	if (passkeySession) redirect(303, returnTo ?? '/');
	const needsSetup = !(await new PasskeyStore(platform.env.DB, authOrigin).hasOwner());
	return { needsSetup, setupAvailable: hasSetupKey(platform.env.AUTH_SETUP_KEY), returnTo };
};
