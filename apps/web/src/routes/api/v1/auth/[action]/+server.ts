import { json } from '@sveltejs/kit';
import { apiError } from '$lib/server/api.ts';
import { authCookies, hasSetupKey, matchesSetupKey } from '$lib/server/auth.ts';
import {
	PasskeyError,
	PasskeyStore,
	PASSKEY_FLOW_MAX_AGE,
	PASSKEY_SESSION_MAX_AGE
} from '$lib/server/passkeys.ts';
import type { RequestHandler } from './$types';

const maxBodyBytes = 32_768;

async function readAuthBody(request: Request): Promise<Record<string, unknown> | null> {
	if (
		!request.body ||
		request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
	)
		return null;
	const reader = request.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let size = 0;
	let body = '';
	try {
		for (;;) {
			const entry = await reader.read();
			if (entry.done) break;
			size += entry.value.byteLength;
			if (size > maxBodyBytes) {
				await reader.cancel();
				return null;
			}
			body += decoder.decode(entry.value, { stream: true });
		}
		const value: unknown = JSON.parse(body + decoder.decode());
		return value !== null && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	} finally {
		reader.releaseLock();
	}
}

export const POST: RequestHandler = async ({ locals, platform, request, params, cookies }) => {
	const { authOrigin, passkeySession } = locals;
	const bindings = platform?.env;
	if (!authOrigin || !bindings?.DB)
		return apiError(404, 'auth_unavailable', 'Sign-in is unavailable');

	const store = new PasskeyStore(bindings.DB, authOrigin);
	const names = authCookies(authOrigin);
	const { action } = params;
	const body = await readAuthBody(request);
	if (!body) return apiError(400, 'invalid_request', 'Use a valid WebAuthn JSON request');
	try {
		if (action === 'logout') {
			await store.revokeSession(cookies.get(names.session));
			cookies.delete(names.session, names.options);
			cookies.delete(names.flow, names.options);
			return json({ ok: true });
		}
		if (action === 'remove') {
			if (!passkeySession) return apiError(401, 'authentication_required', 'Sign in to continue');
			if (typeof body.credentialId !== 'string')
				return apiError(400, 'invalid_request', 'Choose a credential');
			await store.removeCredential(body.credentialId, passkeySession);
			return json({ ok: true });
		}
		const [kind, step, extra] = action.split('-');
		if (
			extra !== undefined ||
			(kind !== 'setup' && kind !== 'login' && kind !== 'add') ||
			(step !== 'options' && step !== 'verify')
		) {
			return apiError(404, 'auth_route_not_found', 'Sign-in route not found');
		}
		if (kind === 'setup') {
			if (!hasSetupKey(bindings.AUTH_SETUP_KEY))
				return apiError(503, 'setup_unavailable', 'Set an installation setup key first');
			if (!(await matchesSetupKey(bindings.AUTH_SETUP_KEY, body.setupKey)))
				return apiError(403, 'invalid_setup_key', 'The setup key does not match');
		}
		const session = passkeySession ?? undefined;
		if (step === 'options') {
			const { flowToken, options } = await store.begin(kind, session);
			cookies.set(names.flow, flowToken, { ...names.options, maxAge: PASSKEY_FLOW_MAX_AGE });
			return json(options);
		}
		const flowToken = cookies.get(names.flow);
		cookies.delete(names.flow, names.options);
		const label = typeof body.label === 'string' ? body.label : undefined;
		const { token } = await store.complete(kind, flowToken, body.response, session, label);
		if (token) {
			await store.revokeSession(cookies.get(names.session));
			cookies.set(names.session, token, { ...names.options, maxAge: PASSKEY_SESSION_MAX_AGE });
		}
		return json({ ok: true });
	} catch (error) {
		if (error instanceof PasskeyError) return apiError(error.status, error.code, error.message);
		console.error(JSON.stringify({ message: 'Passkey request failed' }));
		return apiError(500, 'auth_error', 'Sign-in service could not complete the request');
	}
};
