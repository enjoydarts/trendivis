import { json } from '@sveltejs/kit';
import { apiError } from '$lib/server/api.ts';
import { readMarketRequestBody } from '$lib/server/market-connection.ts';
import { LogoDevVault } from '$lib/server/logo-dev-settings.ts';
import { MarketVaultError, loadMarketVaultKey } from '$lib/server/market-vault.ts';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, platform }) => {
	const origin = new URL(request.url).origin;
	if (
		request.headers.get('origin') !== origin ||
		(locals.authOrigin && locals.authOrigin.origin !== origin)
	)
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	if (!locals.authOrigin || !locals.passkeySession)
		return apiError(401, 'authentication_required', 'Sign in to continue');
	if (Date.now() - locals.passkeySession.issuedAt >= PASSKEY_FRESH_MAX_AGE * 1000)
		return apiError(
			401,
			'fresh_passkey_required',
			'Sign in with a passkey again to manage API keys'
		);
	const body = await readMarketRequestBody(request);
	if (!body || Object.keys(body).some((key) => !['action', 'apiKey'].includes(key)))
		return apiError(400, 'invalid_request', 'Use a valid Logo.dev connection request');
	if (body.action !== 'save' && body.action !== 'remove')
		return apiError(400, 'invalid_request', 'Choose a valid Logo.dev connection action');
	if (
		body.action === 'save' &&
		(typeof body.apiKey !== 'string' || !/^pk_[\x21-\x7e]{1,509}$/.test(body.apiKey))
	)
		return apiError(400, 'invalid_request', 'Enter a valid Logo.dev publishable key');
	if (body.action === 'remove' && Object.hasOwn(body, 'apiKey'))
		return apiError(400, 'invalid_request', 'API keys can only be sent with the save action');
	const env = platform?.env;
	const key = env?.DB ? await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY) : null;
	if (!env?.DB || !key)
		return apiError(503, 'vault_unavailable', 'Logo.dev key storage is unavailable');
	try {
		const vault = new LogoDevVault(env.DB, key);
		if (body.action === 'save') await vault.save(body.apiKey as string, locals.passkeySession);
		else await vault.remove(locals.passkeySession);
		return json({ ok: true });
	} catch (error) {
		if (error instanceof MarketVaultError && error.code === 'fresh_passkey_required')
			return apiError(
				401,
				'fresh_passkey_required',
				'Sign in with a passkey again to manage API keys'
			);
		return apiError(503, 'vault_unavailable', 'Logo.dev key storage is unavailable');
	}
};
