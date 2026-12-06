import type { Instrument } from '@trendivis/contracts';
import { eodhdTicker } from './eodhd.ts';
import { isProviderSession, marketDataRequest, ProviderError } from './live-http.ts';

const origin = 'https://eodhd.com';
const provider = 'eodhd';
const splitRatio = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/;

interface EodhdSplitConfig {
	apiKey: string;
	fetch?: typeof fetch;
	maxCalls?: number;
	now?: () => Date;
}

export interface EodhdSplitEvent {
	session: string;
	/** Multiplier for prices from sessions strictly before the effective session. */
	priceFactor: number;
}

export interface EodhdSplitObservation {
	instrumentId: string;
	from: string;
	to: string;
	events: EodhdSplitEvent[];
	observedAt: string;
	requests: 1;
}

function priceFactor(value: unknown): number | null {
	if (typeof value !== 'string') return null;
	const match = splitRatio.exec(value);
	if (!match || match[0] !== value) return null;
	const newShares = Number(match[1]);
	const oldShares = Number(match[2]);
	if (!Number.isFinite(newShares) || !Number.isFinite(oldShares)) return null;
	// EODHD supplies new shares per old share. Earlier prices use the inverse ratio.
	const factor = oldShares / newShares;
	return Number.isFinite(factor) && factor > 0 ? factor : null;
}

function splitEvents(payload: unknown, from: string, to: string): EodhdSplitEvent[] {
	if (!Array.isArray(payload))
		throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD split response');
	const sessions = new Set<string>();
	const events: EodhdSplitEvent[] = [];
	for (const row of payload) {
		if (typeof row !== 'object' || row === null || Array.isArray(row))
			throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD split row');
		const { date, split } = row as Record<string, unknown>;
		const factor = priceFactor(split);
		if (
			!isProviderSession(date) ||
			date < from ||
			date > to ||
			sessions.has(date) ||
			factor === null
		) {
			throw new ProviderError(provider, 'invalid_response', 'Invalid EODHD split row');
		}
		sessions.add(date);
		events.push({ session: date, priceFactor: factor });
	}
	return events.sort((left, right) => left.session.localeCompare(right.session));
}

/** Read one inclusive split-history window for an EODHD US stock or ETF instrument. */
export function createEodhdSplitReader(config: EodhdSplitConfig) {
	const { apiKey } = config;
	if (!apiKey.trim()) throw new ProviderError(provider, 'invalid_request', 'Missing EODHD API key');
	const request = marketDataRequest(provider, origin, config.maxCalls ?? 20, config.fetch);
	const now = config.now ?? (() => new Date());

	return async (
		instrument: Instrument,
		from: string,
		to: string
	): Promise<EodhdSplitObservation> => {
		if (!isProviderSession(from) || !isProviderSession(to) || from > to)
			throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD split date range');
		const { id: instrumentId, symbol } = instrument;
		if (
			instrument.provider !== provider ||
			instrument.market !== 'US' ||
			instrument.currency !== 'USD' ||
			instrument.timezone !== 'America/New_York' ||
			(instrument.asset !== 'stock' && instrument.asset !== 'etf') ||
			instrumentId !== `eodhd:US:${symbol}` ||
			eodhdTicker(symbol) !== symbol ||
			symbol.endsWith('.INDX')
		) {
			throw new ProviderError(provider, 'invalid_request', 'Use a US EODHD stock or ETF');
		}
		const url = new URL(`/api/splits/${encodeURIComponent(symbol)}.US`, origin);
		url.searchParams.set('api_token', apiKey);
		url.searchParams.set('fmt', 'json');
		url.searchParams.set('from', from);
		url.searchParams.set('to', to);
		const payload = await request(url);
		const observed = now();
		if (!Number.isFinite(observed.getTime()))
			throw new ProviderError(provider, 'invalid_request', 'Invalid EODHD observation clock');
		return {
			instrumentId,
			from,
			to,
			events: splitEvents(payload, from, to),
			observedAt: observed.toISOString(),
			requests: 1
		};
	};
}
