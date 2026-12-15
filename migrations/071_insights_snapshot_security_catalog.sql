CREATE TABLE insights_snapshot_security_catalog (
	snapshot_id TEXT NOT NULL REFERENCES insights_snapshots(snapshot_id) ON DELETE CASCADE,
	market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
	instrument_id TEXT NOT NULL,
	session TEXT NOT NULL,
	PRIMARY KEY (snapshot_id, instrument_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX insights_snapshot_security_lookup
	ON insights_snapshot_security_catalog (market, instrument_id, session DESC, snapshot_id DESC);
