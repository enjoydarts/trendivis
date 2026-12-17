CREATE TABLE market_index_backfill_cursors (
	provider TEXT PRIMARY KEY CHECK (provider IN ('jquants', 'eodhd')),
	from_date TEXT NOT NULL CHECK (from_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	to_date TEXT NOT NULL CHECK (to_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	next_date TEXT CHECK (next_date IS NULL OR next_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'complete')),
	retry_at INTEGER NOT NULL DEFAULT 0,
	lease_token TEXT,
	lease_expires_at INTEGER,
	processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
	saved_count INTEGER NOT NULL DEFAULT 0 CHECK (saved_count >= 0),
	missing_count INTEGER NOT NULL DEFAULT 0 CHECK (missing_count >= 0),
	updated_at INTEGER NOT NULL DEFAULT 0,
	CHECK (from_date <= to_date),
	CHECK (next_date IS NULL OR (next_date >= from_date AND next_date <= to_date)),
	CHECK (
		(status = 'running' AND next_date IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
		OR (status != 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)
	),
	CHECK ((status = 'complete' AND next_date IS NULL) OR (status != 'complete' AND next_date IS NOT NULL))
) WITHOUT ROWID;
