export interface AuthBindings {
	AUTH_ORIGIN?: string;
	AUTH_SETUP_KEY?: string;
	MARKET_DATA_VAULT_KEY?: string;
}

const setupKeyPattern = /^[a-zA-Z0-9_-]{32,128}$/;
const publicAuthPosts = new Set([
	'/preferences',
	'/api/v1/auth/setup-options',
	'/api/v1/auth/setup-verify',
	'/api/v1/auth/login-options',
	'/api/v1/auth/login-verify'
]);

export function configuredAuthOrigin(value: string): URL | null {
	try {
		const url = new URL(value);
		if (url.origin !== value) return null;
		if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))
			return url;
	} catch {
		return null;
	}
	return null;
}

export function isPublicAuthRequest(method: string, pathname: string) {
	return (
		((method === 'GET' || method === 'HEAD') && pathname === '/login') ||
		(method === 'POST' && publicAuthPosts.has(pathname))
	);
}

export function authCookies(origin: URL) {
	const secure = origin.protocol === 'https:';
	return {
		session: secure ? '__Host-trendivis-session' : 'trendivis-local-session',
		flow: secure ? '__Host-trendivis-webauthn' : 'trendivis-local-webauthn',
		options: { path: '/', httpOnly: true, sameSite: 'strict' as const, secure }
	};
}

export function hasSetupKey(configuredKey: unknown): configuredKey is string {
	return typeof configuredKey === 'string' && setupKeyPattern.test(configuredKey);
}

export async function matchesSetupKey(configuredKey: unknown, suppliedKey: unknown) {
	if (!hasSetupKey(configuredKey) || !hasSetupKey(suppliedKey)) return false;
	const encoder = new TextEncoder();
	const [configured, supplied] = await Promise.all(
		[configuredKey, suppliedKey].map(
			async (key) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key)))
		)
	);
	let difference = 0;
	for (let index = 0; index < configured.length; index++) {
		difference |= configured[index] ^ supplied[index];
	}
	return difference === 0;
}
