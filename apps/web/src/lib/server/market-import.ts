import { json } from '@sveltejs/kit';
import { fetchMarketHistory, marketPreviewRequest } from '@trendivis/providers';
import { apiError } from './api.ts';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
import { marketProviderErrorResponse, readMarketRequestBody } from './market-connection.ts';
import type { MarketImportStore } from './market-import-store.ts';
import type { MarketVault } from './market-vault.ts';
import type { PasskeySession } from './passkeys.ts';

interface MarketImportContext {
	authOrigin: URL | null;
	passkeySession: PasskeySession | null;
	vault: Pick<MarketVault, 'read'> | null;
	store: Pick<MarketImportStore, 'save'> | null;
	budget: MarketRequestBudget | null;
}

const importFields = new Set(['provider', 'symbol', 'from', 'to', 'maxCalls']);

function vaultUnavailable() {
	return apiError(503, 'vault_unavailable', 'Provider API key storage is unavailable');
}

function importStorageUnavailable() {
	return apiError(
		503,
		'market_import_unavailable',
		'Imported market history storage is unavailable'
	);
}

export async function postMarketImport(
	request: Request,
	{ authOrigin, passkeySession, vault, store, budget }: MarketImportContext,
	fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
	const { origin } = new URL(request.url);
	if (request.headers.get('origin') !== origin || (authOrigin && authOrigin.origin !== origin))
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	if (!authOrigin || !passkeySession)
		return apiError(401, 'authentication_required', 'Sign in to continue');

	const body = await readMarketRequestBody(request);
	if (!body || Object.keys(body).some((field) => !importFields.has(field)))
		return apiError(400, 'invalid_request', 'Use a valid market import JSON request');
	let boundedRequest: ReturnType<typeof marketPreviewRequest>;
	try {
		boundedRequest = marketPreviewRequest(
			body.provider,
			body.symbol,
			body.from,
			body.to,
			body.maxCalls
		);
	} catch {
		return apiError(
			400,
			'invalid_request',
			'Choose a provider and use an instrument code, a date range of up to 31 days, and a call budget from 2 to 5'
		);
	}
	if (!vault) return vaultUnavailable();
	if (!store) return importStorageUnavailable();

	let apiKey: string | null;
	try {
		apiKey = await vault.read(boundedRequest.provider);
	} catch {
		return vaultUnavailable();
	}
	if (!apiKey) return apiError(409, 'provider_not_configured', 'Save a provider API key first');

	let history: Awaited<ReturnType<typeof fetchMarketHistory>>;
	try {
		const result = await runBudgetedMarketRequest(
			budget,
			boundedRequest,
			fetchImpl,
			(meteredFetch) => fetchMarketHistory(boundedRequest, apiKey, meteredFetch)
		);
		if (result instanceof Response) return result;
		history = result;
	} catch (error) {
		return marketProviderErrorResponse(error, 'The market data could not be fetched');
	}
	const observedAt = new Date().toISOString();
	try {
		const { id, instrument, from, to, requests, received, stored, duplicates } = await store.save({
			...history,
			from: boundedRequest.from,
			to: boundedRequest.to,
			observedAt
		});
		return json({ id, instrument, from, to, requests, observedAt, received, stored, duplicates });
	} catch {
		return importStorageUnavailable();
	}
}
