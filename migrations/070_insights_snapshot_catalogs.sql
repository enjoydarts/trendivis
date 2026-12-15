CREATE TABLE insights_snapshot_catalogs (
	snapshot_id TEXT PRIMARY KEY NOT NULL REFERENCES insights_snapshots(snapshot_id) ON DELETE CASCADE,
	object_key TEXT NOT NULL UNIQUE,
	sha256 TEXT NOT NULL,
	byte_length INTEGER NOT NULL CHECK (byte_length > 0)
) STRICT, WITHOUT ROWID;
