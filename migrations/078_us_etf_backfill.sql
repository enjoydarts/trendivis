-- Independent, resumable one-year anchor captures for the US ETF roster.
-- Keeps stock daily universe scans unchanged while sharing their immutable R2
-- capture key format and recent-row payload shape.
CREATE TABLE IF NOT EXISTS insights_us_etf_backfill_jobs (
	session_date TEXT PRIMARY KEY NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'failed', 'complete')),
	roster_sha256 TEXT NOT NULL,
	expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
	cutoff TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS insights_us_etf_backfill_symbols (
	session_date TEXT NOT NULL REFERENCES insights_us_etf_backfill_jobs(session_date) ON DELETE CASCADE,
	symbol TEXT NOT NULL,
	name TEXT NOT NULL,
	venue TEXT NOT NULL CHECK (venue IN ('NYSE', 'Nasdaq')),
	etf_venue TEXT NOT NULL,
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
	PRIMARY KEY (session_date, security_id)
);

CREATE INDEX IF NOT EXISTS insights_us_etf_backfill_claim
	ON insights_us_etf_backfill_symbols (session_date, status, lease_until, security_id);
CREATE INDEX IF NOT EXISTS insights_us_etf_backfill_latest
	ON insights_us_etf_backfill_symbols (security_id, session_date DESC)
	WHERE status='complete' AND has_data=1;
