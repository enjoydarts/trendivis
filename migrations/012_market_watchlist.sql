CREATE TABLE market_watchlist (
	provider TEXT NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
	symbol TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	PRIMARY KEY (provider, symbol)
) WITHOUT ROWID;
