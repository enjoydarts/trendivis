CREATE TABLE IF NOT EXISTS insights_us_universe_jobs (
	session_date TEXT PRIMARY KEY NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'failed', 'complete')),
	roster_sha256 TEXT NOT NULL,
	expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
	cutoff TEXT NOT NULL,
	fx_json TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS insights_us_universe_symbols (
	session_date TEXT NOT NULL REFERENCES insights_us_universe_jobs(session_date) ON DELETE CASCADE,
	symbol TEXT NOT NULL,
	name TEXT NOT NULL,
	venue TEXT NOT NULL CHECK (venue IN ('NYSE', 'Nasdaq')),
	identity TEXT NOT NULL,
	security_id TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'complete', 'failed')),
	attempts INTEGER NOT NULL DEFAULT 0,
	lease_until INTEGER,
	retry_after INTEGER,
	claim_token TEXT,
	last_error_code TEXT,
	has_data INTEGER CHECK (has_data IS NULL OR has_data IN (0, 1)),
	raw_object_key TEXT,
	recent_json TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (session_date, symbol)
);

CREATE INDEX IF NOT EXISTS insights_us_universe_claim
	ON insights_us_universe_symbols (session_date, status, lease_until, symbol);
CREATE INDEX IF NOT EXISTS insights_us_universe_complete
	ON insights_us_universe_jobs (status, session_date DESC);
