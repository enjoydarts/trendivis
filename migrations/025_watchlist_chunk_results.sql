CREATE TABLE watchlist_chunk_results (
  run_key TEXT NOT NULL REFERENCES analysis_runs (run_key) ON DELETE CASCADE
    CHECK (length(run_key) = 64 AND run_key NOT GLOB '*[^a-f0-9]*'),
  part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 9007199254740991),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 9007199254740991),
  artifact_sha256 TEXT NOT NULL
    CHECK (length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^a-f0-9]*'),
  failed INTEGER NOT NULL CHECK (failed IN (0, 1)),
  PRIMARY KEY (run_key, part_index, attempt)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX watchlist_chunk_results_success
  ON watchlist_chunk_results (run_key, part_index) WHERE failed = 0;
