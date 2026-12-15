CREATE TABLE insights_saved_company (
	owner_key TEXT NOT NULL,
	mode TEXT NOT NULL CHECK (mode IN ('demo', 'private')),
	market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
	instrument_id TEXT NOT NULL,
	snapshot_id TEXT NOT NULL,
	goals_json TEXT NOT NULL DEFAULT '[]',
	budget_yen TEXT,
	budget_usd TEXT,
	baseline_json TEXT NOT NULL DEFAULT '{}',
	memo TEXT NOT NULL DEFAULT '' CHECK (length(memo) <= 500),
	version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
	seen_snapshot_id TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (owner_key, mode, market, instrument_id)
);

CREATE INDEX insights_saved_owner_order
	ON insights_saved_company (owner_key, mode, updated_at DESC, instrument_id);
