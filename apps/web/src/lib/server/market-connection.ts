import { json } from '@sveltejs/kit';
import { marketPreviewRequest, previewMarketHistory, ProviderError } from '@trendivis/providers';
import { apiError } from './api.ts';
import { isFixtureRequest } from './workbench.ts';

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
	fixtureMode: string | undefined;
	clientAddress: string | null;
	signedIn: boolean;
}

export function isLocalMarketConnection(
	url: URL,
	authOrigin: URL | null,
	fixtureMode: string | undefined,
	clientAddress: string | null
): boolean {
	return (
		authOrigin?.hostname === 'localhost' &&
		authOrigin.origin === url.origin &&
		Boolean(clientAddress) &&
		isFixtureRequest(url, fixtureMode, clientAddress)
	);
}

async function readConnectionBody(request: Request): Promise<Record<string, unknown> | null> {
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

export async function postMarketConnection(
	request: Request,
	{ authOrigin, fixtureMode, clientAddress, signedIn }: MarketConnectionContext,
	fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
	const url = new URL(request.url);
	if (request.headers.get('origin') !== url.origin)
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	if (!signedIn) return apiError(401, 'authentication_required', 'Sign in to continue');
	if (!isLocalMarketConnection(url, authOrigin, fixtureMode, clientAddress))
		return apiError(403, 'market_connection_unavailable', 'Use the configured localhost URL');

	const body = await readConnectionBody(request);
	if (!body) return apiError(400, 'invalid_request', 'Use a valid market connection JSON request');
	const { provider, symbol, from, to, apiKey, maxCalls } = body;
	if (provider !== 'jquants' && provider !== 'eodhd')
		return apiError(400, 'invalid_request', 'Choose J-Quants or EODHD');
	if (typeof apiKey !== 'string' || !apiKeyPattern.test(apiKey))
		return apiError(400, 'invalid_request', 'Enter a valid provider API key');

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
	try {
		return json(await previewMarketHistory(previewRequest, apiKey, fetchImpl));
	} catch (error) {
		if (error instanceof ProviderError) {
			const [status, message] = providerErrors[error.code];
			return apiError(status, `provider_${error.code}`, message);
		}
		return apiError(502, 'provider_error', 'The provider preview could not be completed');
	}
}
