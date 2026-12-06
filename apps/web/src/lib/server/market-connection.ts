import { json } from '@sveltejs/kit';
import { marketPreviewRequest, previewMarketHistory, ProviderError } from '@trendivis/providers';
import { apiError } from './api.ts';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
import { MarketVaultError, type MarketVault } from './market-vault.ts';
import { PASSKEY_FRESH_MAX_AGE, type PasskeySession } from './passkeys.ts';

const maxBodyBytes = 8_192;
const apiKeyPattern = /^[\x21-\x7e]{1,512}$/;
const providerErrors: Record<ProviderError['code'], [status: number, message: string]> = {
	invalid_request: [400, 'The provider could not use the request parameters'],
	invalid_response: [502, 'The provider did not return the expected market data'],
	budget_exhausted: [422, 'The provider request budget was exhausted'],
	authentication: [502, 'The provider denied the request. Check the API key and data access.'],
	rate_limited: [429, 'The provider request rate limit was reached'],
	http_error: [502, 'The provider returned an error'],
	transport_error: [502, 'The provider request could not be completed']
};

interface MarketConnectionContext {
	authOrigin: URL | null;
	passkeySession: PasskeySession | null;
	vault: Pick<MarketVault, 'read' | 'save' | 'remove'> | null;
	budget: MarketRequestBudget | null;
}

function freshPasskeyRequired() {
	return apiError(401, 'fresh_passkey_required', 'Sign in with a passkey again to manage API keys');
}

function vaultUnavailable() {
	return apiError(503, 'vault_unavailable', 'Provider API key storage is unavailable');
}

export async function readMarketRequestBody(
	request: Request
): Promise<Record<string, unknown> | null> {
	if (
		!request.body ||
		request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
	)
		return null;
	const reader = request.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let bytes = 0;
	let body = '';
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > maxBodyBytes) {
				await reader.cancel();
				return null;
			}
			body += decoder.decode(part.value, { stream: true });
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

export function marketProviderErrorResponse(error: unknown, fallbackMessage: string): Response {
	if (error instanceof ProviderError) {
		const [status, message] = providerErrors[error.code];
		return apiError(status, `provider_${error.code}`, message);
	}
	return apiError(502, 'provider_error', fallbackMessage);
}

async function runPreview(
	previewRequest: ReturnType<typeof marketPreviewRequest>,
	apiKey: string,
	budget: MarketRequestBudget | null,
	fetchImpl: typeof fetch
): Promise<Response> {
	try {
		const result = await runBudgetedMarketRequest(
			budget,
			previewRequest,
			fetchImpl,
			(meteredFetch) => previewMarketHistory(previewRequest, apiKey, meteredFetch)
		);
		return result instanceof Response ? result : json(result);
	} catch (error) {
		return marketProviderErrorResponse(error, 'The provider preview could not be completed');
	}
}

export async function postMarketConnection(
	request: Request,
	{ authOrigin, passkeySession, vault, budget }: MarketConnectionContext,
	fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
	const { origin } = new URL(request.url);
	if (request.headers.get('origin') !== origin || (authOrigin && authOrigin.origin !== origin))
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	if (!authOrigin || !passkeySession)
		return apiError(401, 'authentication_required', 'Sign in to continue');

	const body = await readMarketRequestBody(request);
	if (!body) return apiError(400, 'invalid_request', 'Use a valid market connection JSON request');
	const { action, provider, symbol, from, to, apiKey, maxCalls } = body;
	if (provider !== 'jquants' && provider !== 'eodhd')
		return apiError(400, 'invalid_request', 'Choose J-Quants or EODHD');
	if (action !== 'save' && Object.hasOwn(body, 'apiKey'))
		return apiError(400, 'invalid_request', 'API keys can only be sent with the save action');

	if (action === 'save' || action === 'remove') {
		if (!vault) return vaultUnavailable();
		if (Date.now() - passkeySession.issuedAt >= PASSKEY_FRESH_MAX_AGE * 1000)
			return freshPasskeyRequired();
		try {
			if (action === 'save') {
				if (typeof apiKey !== 'string' || !apiKeyPattern.test(apiKey))
					return apiError(400, 'invalid_request', 'Enter a valid provider API key');
				await vault.save(provider, apiKey, passkeySession);
			} else {
				await vault.remove(provider, passkeySession);
			}
			return json({ ok: true });
		} catch (error) {
			if (error instanceof MarketVaultError && error.code === 'fresh_passkey_required')
				return freshPasskeyRequired();
			return vaultUnavailable();
		}
	}

	if (action !== 'check')
		return apiError(400, 'invalid_request', 'Choose a valid market connection action');
	let previewRequest: ReturnType<typeof marketPreviewRequest>;
	try {
		previewRequest = marketPreviewRequest(provider, symbol, from, to, maxCalls);
	} catch {
		return apiError(
			400,
			'invalid_request',
			'Use a valid instrument code, a date range of up to 31 days, and a call budget from 2 to 5'
		);
	}
	if (!vault) return vaultUnavailable();
	let savedKey: string | null;
	try {
		savedKey = await vault.read(provider);
	} catch {
		return vaultUnavailable();
	}
	if (!savedKey) return apiError(409, 'provider_not_configured', 'Save a provider API key first');
	return runPreview(previewRequest, savedKey, budget, fetchImpl);
}
