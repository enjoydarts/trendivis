ALTER TABLE insights_us_universe_symbols ADD COLUMN recent_batch_id TEXT;

CREATE TABLE IF NOT EXISTS insights_us_universe_recent_batches (
	session_date TEXT NOT NULL REFERENCES insights_us_universe_jobs(session_date) ON DELETE CASCADE,
	batch_id TEXT NOT NULL,
	object_key TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (session_date, batch_id)
);

CREATE INDEX IF NOT EXISTS insights_us_universe_recent_batch_lookup
	ON insights_us_universe_symbols (session_date, recent_batch_id, symbol)
	WHERE recent_batch_id IS NOT NULL;
