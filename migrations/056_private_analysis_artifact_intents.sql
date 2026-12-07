CREATE TABLE private_analysis_artifact_coverage (
  run_key TEXT PRIMARY KEY REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version = 1)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER private_analysis_register_artifact_coverage
AFTER INSERT ON analysis_runs
WHEN NEW.source = 'private'
  AND (NEW.scope = 'default' OR (NEW.scope = 'watchlist' AND NEW.market = 'JP'))
BEGIN
  INSERT INTO private_analysis_artifact_coverage (run_key) VALUES (NEW.run_key);
END;

CREATE TABLE private_analysis_artifact_intents (
  run_key TEXT NOT NULL CHECK (length(run_key) = 64 AND run_key NOT GLOB '*[^0-9a-f]*'),
  artifact_key TEXT NOT NULL CHECK (length(artifact_key) BETWEEN 1 AND 255),
  write_id TEXT NOT NULL,
  issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  settled_at TEXT,
  PRIMARY KEY (run_key, artifact_key, write_id),
  CHECK (settled_at IS NULL OR settled_at >= issued_at)
) STRICT, WITHOUT ROWID;
