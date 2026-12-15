CREATE TABLE insights_snapshots (
	sequence INTEGER PRIMARY KEY AUTOINCREMENT,
	snapshot_id TEXT NOT NULL UNIQUE,
	mode TEXT NOT NULL CHECK (mode = 'private'),
	market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
	session TEXT NOT NULL,
	time_zone TEXT NOT NULL,
	scope TEXT CHECK (scope IS NULL OR scope IN ('full', 'imported')),
	source_cutoff TEXT NOT NULL,
	input_sha256 TEXT NOT NULL,
	company_count INTEGER NOT NULL CHECK (company_count >= 0),
	chunk_count INTEGER NOT NULL CHECK (chunk_count >= 1),
	fx_json TEXT,
	benchmark_json TEXT,
	summary_json TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('building', 'complete', 'deleting')),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	completed_at INTEGER,
	UNIQUE (mode, market, session, snapshot_id)
);

CREATE INDEX insights_snapshots_history
	ON insights_snapshots (mode, market, session DESC, source_cutoff DESC, sequence DESC)
	WHERE status = 'complete';

CREATE TABLE insights_snapshot_chunks (
	snapshot_id TEXT NOT NULL REFERENCES insights_snapshots (snapshot_id) ON DELETE CASCADE,
	chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
	object_key TEXT NOT NULL UNIQUE,
	sha256 TEXT NOT NULL,
	company_count INTEGER NOT NULL CHECK (company_count > 0),
	byte_length INTEGER NOT NULL CHECK (byte_length > 0),
	PRIMARY KEY (snapshot_id, chunk_index)
);

CREATE TABLE insights_latest_snapshots (
	mode TEXT NOT NULL CHECK (mode = 'private'),
	market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
	snapshot_id TEXT NOT NULL UNIQUE REFERENCES insights_snapshots (snapshot_id),
	PRIMARY KEY (mode, market)
);
