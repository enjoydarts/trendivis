CREATE TABLE IF NOT EXISTS insights_us_api_attempts (
	 session_date TEXT PRIMARY KEY NOT NULL,
	 status TEXT NOT NULL CHECK (status IN ('running', 'error', 'complete')),
	 lease_until INTEGER NOT NULL,
	 updated_at INTEGER NOT NULL,
	 attempts INTEGER NOT NULL DEFAULT 0,
	 claim_token TEXT
);

CREATE INDEX IF NOT EXISTS insights_us_api_attempts_retry
	ON insights_us_api_attempts (status, lease_until);
