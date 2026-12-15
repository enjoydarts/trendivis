CREATE TABLE IF NOT EXISTS insights_us_live_slots (
	session_date TEXT NOT NULL,
	slot_at INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'empty', 'failed')),
	object_key TEXT,
	quote_timestamp INTEGER,
	quote_count INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (session_date, slot_at)
);

CREATE INDEX IF NOT EXISTS insights_us_live_latest
	ON insights_us_live_slots (session_date DESC, slot_at DESC, status);
