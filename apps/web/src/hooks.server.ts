import type { Handle } from '@sveltejs/kit';
import { apiError, isSameOrigin } from '$lib/server/api.ts';
import { authCookies, configuredAuthOrigin, isPublicAuthRequest } from '$lib/server/auth.ts';
import { PasskeyStore } from '$lib/server/passkeys.ts';
import { isLocale, isTheme, localeCookie, themeCookie } from '$lib/server/preferences.ts';
import { createWorkbench, isFixtureRequest } from '$lib/server/workbench.ts';

function secureResponse(response: Response) {
	const headers = new Headers(response.headers);
	headers.set('cache-control', 'private, no-store');
	headers.set('x-content-type-options', 'nosniff');
	headers.set('x-frame-options', 'DENY');
	headers.set('referrer-policy', 'same-origin');
	headers.set(
		'permissions-policy',
		'publickey-credentials-create=(self), publickey-credentials-get=(self)'
	);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export const handle: Handle = async ({ event, resolve }) => {
	const { request, url } = event;
	const api = url.pathname.startsWith('/api/');
	const deny = (status: number, code: string, message: string) =>
		secureResponse(api ? apiError(status, code, message) : new Response(message, { status }));
	const env = event.platform?.env;
	const authOrigin = env?.AUTH_ORIGIN === undefined ? null : configuredAuthOrigin(env.AUTH_ORIGIN);
	if (env?.AUTH_ORIGIN !== undefined && !authOrigin)
		return deny(503, 'auth_configuration_invalid', 'Set a valid installation origin');
	if (authOrigin) {
		if (authOrigin.origin !== url.origin)
			return deny(403, 'invalid_origin', 'Use the configured installation URL');
		if (env?.FIXTURE_MODE !== 'enabled')
			return deny(403, 'fixture_disabled', 'Fixture mode is unavailable');
	} else if (!isFixtureRequest(url, env?.FIXTURE_MODE, event.getClientAddress())) {
		return deny(
			403,
			'fixture_disabled',
			'Unauthenticated fixture mode is available only on localhost'
		);
	}
	if (!env?.DB || !env.HISTORY)
		return deny(503, 'storage_unavailable', 'Fixture bindings are unavailable');
	if (!safeMethods.has(request.method)) {
		const matches = authOrigin
			? request.headers.get('origin') === authOrigin.origin
			: isSameOrigin(request, url);
		if (!matches) return deny(403, 'invalid_origin', 'Request origin does not match');
	}

	event.locals.authOrigin = authOrigin;
	event.locals.passkeySession = null;
	if (authOrigin) {
		const cookie = event.cookies.get(authCookies(authOrigin).session);
		try {
			event.locals.passkeySession = await new PasskeyStore(env.DB, authOrigin).session(cookie);
		} catch {
			return deny(503, 'auth_storage_unavailable', 'Authentication storage is unavailable');
		}
		if (!event.locals.passkeySession && !isPublicAuthRequest(request.method, url.pathname)) {
			if (api) return deny(401, 'authentication_required', 'Sign in to continue');
			return secureResponse(new Response(null, { status: 303, headers: { location: '/login' } }));
		}
	}

	const locale = event.cookies.get(localeCookie);
	const theme = event.cookies.get(themeCookie);
	event.locals.locale = isLocale(locale) ? locale : 'en';
	event.locals.theme = isTheme(theme) ? theme : 'dark';
	event.locals.workbench = createWorkbench(env.DB, env.HISTORY);

	return secureResponse(
		await resolve(event, {
			transformPageChunk: ({ html }) =>
				html.replace(
					'<html lang="en" data-theme="dark"',
					`<html lang="${event.locals.locale}" data-theme="${event.locals.theme}"`
				)
		})
	);
};
