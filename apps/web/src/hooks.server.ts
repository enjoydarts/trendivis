import type { Handle } from '@sveltejs/kit';
import { withD1Usage } from '$lib/server/d1-usage.ts';
import { apiError, isSameOrigin } from '$lib/server/api.ts';
import {
	authCookies,
	configuredAuthOrigin,
	isPasskeyEntryRequest,
	isInsightsPath,
	isPrivateAnalysisOwnerPath,
	isPrivateAnalysisWorkerPath,
	isPrivateAnalysisWorkerRequest,
	isPrivateCsvOwnerPath,
	isPrivateMarketOperationsOwnerPath,
	isPublicAuthRequest,
	matchesAnalysisWorkerKey,
	privateOwnerPageTarget
} from '$lib/server/auth.ts';
import { PasskeyStore } from '$lib/server/passkeys.ts';
import { isTheme, localeCookie, preferredLocale, themeCookie } from '$lib/server/preferences.ts';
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
const fixtureApiPath =
	/^\/api\/v1\/(?:analysis|backtests|dashboard|instruments|runs|signals)(?:\/|$)/;
const fixturePagePath = /^\/(?:analysis|signals)(?:\/|$)/;

export const handle: Handle = async (input) => {
	const { event } = input;
	const platform = event.platform;
	if (!platform?.env.D1_USAGE || !platform.env.DB) return handleRequest(input);
	return withD1Usage(
		platform.env,
		'web',
		async (env) => {
			event.platform = { ...platform, env };
			return handleRequest(input);
		},
		platform.ctx
	);
};

const handleRequest: Handle = async ({ event, resolve }) => {
	const { request, url } = event;
	const api = url.pathname.startsWith('/api/');
	const deny = (status: number, code: string, message: string) =>
		secureResponse(api ? apiError(status, code, message) : new Response(message, { status }));
	const env = event.platform?.env;
	const renewal = env?.RENEWAL_HOME === 'enabled';
	const privateMode = env?.INSIGHTS_MODE === 'private';
	const insightsPath =
		isInsightsPath(url.pathname) ||
		(url.pathname === '/' &&
			privateMode &&
			(request.method === 'GET' || request.method === 'HEAD'));
	const privateInsights = insightsPath && privateMode;
	const retiredFixtureRoute =
		privateMode && (fixtureApiPath.test(url.pathname) || fixturePagePath.test(url.pathname));
	if (insightsPath && env?.INSIGHTS_MODE !== 'demo' && !privateInsights)
		return deny(404, 'insights_disabled', 'Insights are unavailable');
	const authOrigin = env?.AUTH_ORIGIN === undefined ? null : configuredAuthOrigin(env.AUTH_ORIGIN);
	if (env?.AUTH_ORIGIN !== undefined && !authOrigin)
		return deny(503, 'auth_configuration_invalid', 'Set a valid installation origin');
	if (privateInsights && !authOrigin)
		return deny(401, 'authentication_required', 'Passkey sign-in required');
	event.locals.privateAnalysisWorker = false;
	if (isPrivateAnalysisWorkerPath(url.pathname)) {
		if (!isPrivateAnalysisWorkerRequest(request.method, url.pathname))
			return deny(404, 'private_analysis_route_not_found', 'Analysis route not found');
		const origin = request.headers.get('origin');
		if (
			!authOrigin ||
			authOrigin.origin !== url.origin ||
			(origin !== null && origin !== authOrigin.origin)
		)
			return deny(403, 'invalid_origin', 'Use the configured installation URL');
		if (
			!(await matchesAnalysisWorkerKey(
				env?.ANALYSIS_WORKER_KEY,
				request.headers.get('authorization')
			))
		)
			return deny(
				401,
				'analysis_worker_authentication_required',
				'Analysis worker authentication required'
			);
		if (!env?.DB || !env.HISTORY)
			return deny(503, 'private_analysis_storage_unavailable', 'Analysis storage is unavailable');
		event.locals.authOrigin = authOrigin;
		event.locals.passkeySession = null;
		event.locals.privateAnalysisWorker = true;
		return secureResponse(await resolve(event));
	}
	const privateAnalysisOwner = isPrivateAnalysisOwnerPath(url.pathname);
	const privateCsvOwner = isPrivateCsvOwnerPath(request.method, url);
	const privateOwner =
		privateAnalysisOwner ||
		privateCsvOwner ||
		(isPrivateMarketOperationsOwnerPath(request.method, url, renewal) &&
			(url.pathname !== '/connections' || authOrigin !== null));
	if (privateOwner && !authOrigin)
		return deny(403, 'authentication_required', 'Passkey sign-in required');
	if (authOrigin) {
		if (authOrigin.origin !== url.origin)
			return deny(403, 'invalid_origin', 'Use the configured installation URL');
		const passkeyRequest =
			isPasskeyEntryRequest(request.method, url.pathname) ||
			(request.method === 'POST' && url.pathname === '/api/v1/auth/logout');
		if (
			!privateOwner &&
			!insightsPath &&
			!passkeyRequest &&
			!retiredFixtureRoute &&
			env?.FIXTURE_MODE !== 'enabled'
		)
			return deny(403, 'fixture_disabled', 'Fixture mode is unavailable');
	} else if (!isFixtureRequest(url, env?.FIXTURE_MODE, event.getClientAddress())) {
		return deny(
			403,
			'fixture_disabled',
			'Unauthenticated fixture mode is available only on localhost'
		);
	}
	if (!env?.DB || !env.HISTORY) {
		return deny(
			503,
			'storage_unavailable',
			privateOwner ? 'Private storage is unavailable' : 'Fixture bindings are unavailable'
		);
	}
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
			const target =
				privateOwner || insightsPath
					? privateOwnerPageTarget(url.pathname + url.search, renewal)
					: null;
			const location = target ? `/login?${new URLSearchParams({ returnTo: target })}` : '/login';
			return secureResponse(new Response(null, { status: 303, headers: { location } }));
		}
	}
	if (retiredFixtureRoute && api)
		return deny(404, 'fixture_disabled', 'Fixture mode is unavailable');

	const locale = event.cookies.get(localeCookie);
	const theme = event.cookies.get(themeCookie);
	event.locals.locale = preferredLocale(locale, env?.INSIGHTS_MODE);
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
