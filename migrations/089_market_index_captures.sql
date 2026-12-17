CREATE TABLE market_index_captures (
	provider TEXT NOT NULL CHECK (provider IN ('eodhd', 'jquants')),
	date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete')),
	retry_at INTEGER NOT NULL DEFAULT 0,
	lease_token TEXT,
	lease_expires_at INTEGER,
	object_key TEXT,
	row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
	updated_at INTEGER NOT NULL,
	completed_at INTEGER,
	PRIMARY KEY (provider, date),
	CHECK (
		(status = 'running' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
		OR (status != 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)
	),
	CHECK (
		(status = 'complete' AND object_key IS NOT NULL AND completed_at IS NOT NULL)
		OR (status != 'complete' AND object_key IS NULL AND completed_at IS NULL)
	)
) WITHOUT ROWID;

CREATE INDEX market_index_captures_latest
	ON market_index_captures(provider, date DESC)
	WHERE status = 'complete';
