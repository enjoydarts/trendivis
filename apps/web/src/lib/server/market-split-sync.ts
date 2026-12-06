import { json } from '@sveltejs/kit';
import { createEodhdSplitReader } from '@trendivis/providers';
import { apiError } from './api.ts';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
import { marketProviderErrorResponse, readMarketRequestBody } from './market-connection.ts';
import type { MarketImportStore } from './market-import-store.ts';
import { marketSplitRange, type MarketSplitStore } from './market-split-store.ts';
import type { MarketVault } from './market-vault.ts';
import type { PasskeySession } from './passkeys.ts';

interface MarketSplitContext {
	authOrigin: URL | null;
	passkeySession: PasskeySession | null;
	vault: Pick<MarketVault, 'read'> | null;
	instruments: Pick<MarketImportStore, 'getInstrument'> | null;
	store: Pick<MarketSplitStore, 'save'> | null;
	budget: MarketRequestBudget | null;
}

const fields = new Set(['instrumentId', 'from', 'to']);
const eodhdUsId = /^eodhd:US:[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/;
const sessionDate = new Intl.DateTimeFormat('en-US', {
	timeZone: 'America/New_York',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
});

function currentUsSessionDate(): string {
	const { year, month, day } = Object.fromEntries(
		sessionDate.formatToParts(new Date()).map(({ type, value }) => [type, value])
	);
	return `${year}-${month}-${day}`;
}

function storageUnavailable() {
	return apiError(503, 'market_split_unavailable', 'Market split history storage is unavailable');
}

function vaultUnavailable() {
	return apiError(503, 'vault_unavailable', 'Provider API key storage is unavailable');
}

export async function postMarketSplitSync(
	request: Request,
	{ authOrigin, passkeySession, vault, instruments, store, budget }: MarketSplitContext,
	fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
	const { origin } = new URL(request.url);
	if (request.headers.get('origin') !== origin || (authOrigin && authOrigin.origin !== origin))
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	if (!authOrigin || !passkeySession)
		return apiError(401, 'authentication_required', 'Sign in to continue');

	const body = await readMarketRequestBody(request);
	const instrumentId = body?.instrumentId;
	const range = marketSplitRange(body?.from, body?.to);
	if (
		!body ||
		Object.keys(body).some((field) => !fields.has(field)) ||
		typeof instrumentId !== 'string' ||
		instrumentId.length > 'eodhd:US:'.length + 16 ||
		eodhdUsId.exec(instrumentId)?.[0] !== instrumentId ||
		!range ||
		range.to > currentUsSessionDate()
	) {
		return apiError(
			400,
			'invalid_request',
			'Use an imported EODHD US stock or ETF and a historical date range of up to 1830 days'
		);
	}
	if (!instruments || !store) return storageUnavailable();

	let instrument;
	try {
		instrument = await instruments.getInstrument(instrumentId);
	} catch {
		return storageUnavailable();
	}
	if (!instrument)
		return apiError(404, 'instrument_not_found', 'Imported instrument was not found');
	if (
		instrument.id !== instrumentId ||
		instrument.provider !== 'eodhd' ||
		instrument.market !== 'US' ||
		(instrument.asset !== 'stock' && instrument.asset !== 'etf')
	) {
		return apiError(400, 'invalid_request', 'Use an imported EODHD US stock or ETF');
	}
	if (!vault) return vaultUnavailable();

	let apiKey: string | null;
	try {
		apiKey = await vault.read('eodhd');
	} catch {
		return vaultUnavailable();
	}
	if (!apiKey) return apiError(409, 'provider_not_configured', 'Save a provider API key first');

	const { from, to } = range;
	let observation;
	try {
		const result = await runBudgetedMarketRequest(
			budget,
			{ provider: 'eodhd', maxCalls: 1 },
			fetchImpl,
			(meteredFetch) =>
				createEodhdSplitReader({ apiKey, maxCalls: 1, fetch: meteredFetch })(instrument, from, to)
		);
		if (result instanceof Response) return result;
		observation = result;
	} catch (error) {
		return marketProviderErrorResponse(error, 'The market split history could not be fetched');
	}

	try {
		const { revision, observedAt, requests, events } = await store.save(observation);
		return json({
			instrumentId,
			from,
			to,
			revision,
			observedAt,
			requests,
			received: events.length
		});
	} catch {
		return storageUnavailable();
	}
}
