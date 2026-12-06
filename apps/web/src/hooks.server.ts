import { error, type Handle } from '@sveltejs/kit';
import { apiError, isSameOrigin } from '$lib/server/api.ts';
import { isLocale, isTheme, localeCookie, themeCookie } from '$lib/server/preferences.ts';
import { createWorkbench, isFixtureRequest } from '$lib/server/workbench.ts';

export const handle: Handle = async ({ event, resolve }) => {
	const api = event.url.pathname.startsWith('/api/v1/');
	const env = event.platform?.env;
	if (!isFixtureRequest(event.url, env?.FIXTURE_MODE, event.getClientAddress())) {
		if (api)
			return apiError(403, 'fixture_disabled', 'Fixture mode is available only on localhost');
		error(403, 'Fixture mode is available only on localhost');
	}
	if (!env?.DB || !env.HISTORY) {
		if (api) return apiError(503, 'storage_unavailable', 'Local fixture bindings are unavailable');
		error(503, 'Local fixture bindings are unavailable');
	}
	if (event.request.method === 'POST' && !isSameOrigin(event.request, event.url)) {
		if (api) return apiError(403, 'invalid_origin', 'Request origin does not match');
		error(403, 'Request origin does not match');
	}

	const locale = event.cookies.get(localeCookie);
	const theme = event.cookies.get(themeCookie);
	event.locals.locale = isLocale(locale) ? locale : 'en';
	event.locals.theme = isTheme(theme) ? theme : 'dark';
	event.locals.workbench = createWorkbench(env.DB, env.HISTORY);

	const response = await resolve(event, {
		transformPageChunk: ({ html }) =>
			html.replace(
				'<html lang="en" data-theme="dark"',
				`<html lang="${event.locals.locale}" data-theme="${event.locals.theme}"`
			)
	});
	const headers = new Headers(response.headers);
	headers.set('cache-control', 'no-store');
	headers.set('x-content-type-options', 'nosniff');
	headers.set('x-frame-options', 'DENY');
	headers.set('referrer-policy', 'same-origin');
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
};
