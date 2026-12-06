import { eodhdTicker, jQuantsIssueCode, ProviderError } from '@trendivis/providers';

export const marketWatchlistInputLength = 2400;

export interface MarketWatchlistEntry {
	provider: 'jquants' | 'eodhd';
	symbol: string;
	enabled: boolean;
}

interface WatchlistRow extends Omit<MarketWatchlistEntry, 'enabled'> {
	enabled: 0 | 1;
}

function isProvider(provider: unknown): provider is MarketWatchlistEntry['provider'] {
	return provider === 'jquants' || provider === 'eodhd';
}

function normalizeSymbol(provider: MarketWatchlistEntry['provider'], symbol: unknown) {
	if (typeof symbol !== 'string' || symbol.length > marketWatchlistInputLength) return null;
	try {
		return provider === 'jquants' ? jQuantsIssueCode(symbol) : eodhdTicker(symbol);
	} catch (cause) {
		if (cause instanceof ProviderError && cause.code === 'invalid_request') return null;
		throw cause;
	}
}

export class MarketWatchlistStore {
	readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async list({ enabledOnly = false } = {}): Promise<MarketWatchlistEntry[]> {
		const { results } = await this.db
			.prepare(
				`SELECT provider, symbol, enabled FROM market_watchlist
				 WHERE ?1 = 0 OR enabled = 1 ORDER BY provider, symbol`
			)
			.bind(Number(enabledOnly))
			.all<WatchlistRow>();
		return results.map(({ provider, symbol, enabled }) => ({
			provider,
			symbol,
			enabled: enabled === 1
		}));
	}

	/** Returns the number added, or null if any input is invalid. Existing entries keep their state. */
	async add(provider: unknown, input: unknown): Promise<number | null> {
		if (
			!isProvider(provider) ||
			typeof input !== 'string' ||
			input.length > marketWatchlistInputLength
		)
			return null;
		const symbols = new Set<string>();
		for (const token of input.split(/[\s,、，]+/)) {
			if (!token) continue;
			const symbol = normalizeSymbol(provider, token);
			if (!symbol) return null;
			symbols.add(symbol);
		}
		if (!symbols.size) return null;

		const { meta } = await this.db
			.prepare(
				`INSERT INTO market_watchlist (provider, symbol)
				 SELECT ?1, value FROM json_each(?2) WHERE TRUE
				 ON CONFLICT (provider, symbol) DO NOTHING`
			)
			.bind(provider, JSON.stringify([...symbols]))
			.run();
		return meta.changes;
	}

	async setEnabled(provider: unknown, input: unknown, enabled: boolean): Promise<boolean> {
		if (!isProvider(provider)) return false;
		const symbol = normalizeSymbol(provider, input);
		if (!symbol) return false;
		const row = await this.db
			.prepare(
				'UPDATE market_watchlist SET enabled = ?3 WHERE provider = ?1 AND symbol = ?2 RETURNING symbol'
			)
			.bind(provider, symbol, Number(enabled))
			.first();
		return row !== null;
	}

	async remove(provider: unknown, input: unknown): Promise<boolean> {
		if (!isProvider(provider)) return false;
		const symbol = normalizeSymbol(provider, input);
		if (!symbol) return false;
		const { meta } = await this.db
			.prepare('DELETE FROM market_watchlist WHERE provider = ?1 AND symbol = ?2')
			.bind(provider, symbol)
			.run();
		return meta.changes > 0;
	}
}
