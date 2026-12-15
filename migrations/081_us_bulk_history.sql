-- Durable staging for a date-by-date EODHD bulk history bootstrap. The anchor
-- identifies the target snapshot being built. Completed dates are immutable
-- checkpoints that let the worker resume without downloading saved days again.
CREATE TABLE IF NOT EXISTS insights_us_bulk_history_plans (
	anchor TEXT PRIMARY KEY NOT NULL,
	status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'complete')),
	created_at INTEGER NOT NULL,
	FOREIGN KEY (anchor) REFERENCES insights_us_universe_jobs(session_date) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS insights_us_bulk_history_one_active_plan
	ON insights_us_bulk_history_plans(status) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS insights_us_bulk_history_days (
	anchor TEXT NOT NULL,
	session_date TEXT NOT NULL,
	price_count INTEGER NOT NULL CHECK (price_count >= 0),
	split_count INTEGER NOT NULL CHECK (split_count >= 0),
	completed_at INTEGER NOT NULL,
	write_token TEXT NOT NULL,
	PRIMARY KEY (anchor, session_date),
	FOREIGN KEY (anchor) REFERENCES insights_us_bulk_history_plans(anchor) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS insights_us_bulk_history_prices (
	anchor TEXT NOT NULL,
	session_date TEXT NOT NULL,
	symbol TEXT NOT NULL,
	close REAL NOT NULL CHECK (close > 0),
	volume INTEGER NOT NULL CHECK (volume >= 0),
	open REAL,
	high REAL,
	low REAL,
	PRIMARY KEY (anchor, session_date, symbol),
	FOREIGN KEY (anchor, session_date)
		REFERENCES insights_us_bulk_history_days(anchor, session_date) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS insights_us_bulk_history_splits (
	anchor TEXT NOT NULL,
	session_date TEXT NOT NULL,
	symbol TEXT NOT NULL,
	price_factor REAL NOT NULL CHECK (price_factor > 0),
	PRIMARY KEY (anchor, session_date, symbol),
	FOREIGN KEY (anchor, session_date)
		REFERENCES insights_us_bulk_history_days(anchor, session_date) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS insights_us_bulk_history_prices_symbol
	ON insights_us_bulk_history_prices(anchor, symbol, session_date);

CREATE INDEX IF NOT EXISTS insights_us_bulk_history_splits_symbol
	ON insights_us_bulk_history_splits(anchor, symbol, session_date);
