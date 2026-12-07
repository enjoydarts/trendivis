CREATE UNIQUE INDEX watchlist_chunk_results_receipt_identity
  ON watchlist_chunk_results (run_key, part_index, attempt, artifact_sha256);

CREATE TABLE watchlist_receipt_outcome_summaries (
  run_key TEXT NOT NULL,
  part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 799),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^a-f0-9]*'),
  member_count INTEGER NOT NULL CHECK (member_count BETWEEN 1 AND 5),
  failed_count INTEGER NOT NULL CHECK (failed_count BETWEEN 0 AND member_count),
  outcomes_sha256 TEXT NOT NULL CHECK (length(outcomes_sha256) = 64 AND outcomes_sha256 NOT GLOB '*[^a-f0-9]*'),
  PRIMARY KEY (run_key, part_index, attempt),
  FOREIGN KEY (run_key, part_index, attempt, artifact_sha256)
    REFERENCES watchlist_chunk_results (run_key, part_index, attempt, artifact_sha256)
    ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_receipt_instrument_outcomes (
  run_key TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  instrument_id TEXT NOT NULL CHECK (length(instrument_id) BETWEEN 1 AND 250),
  failure_reason TEXT CHECK (length(failure_reason) BETWEEN 1 AND 64),
  PRIMARY KEY (run_key, part_index, attempt, instrument_id),
  FOREIGN KEY (run_key, part_index, attempt)
    REFERENCES watchlist_receipt_outcome_summaries (run_key, part_index, attempt)
    ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
