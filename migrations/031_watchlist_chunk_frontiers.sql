CREATE TABLE watchlist_chunk_frontiers (
  run_key TEXT NOT NULL REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 9007199254740991),
  part_count INTEGER NOT NULL CHECK (part_count BETWEEN 1 AND 800),
  next_part_index INTEGER NOT NULL CHECK (next_part_index BETWEEN 0 AND part_count),
  PRIMARY KEY (run_key, attempt)
) STRICT, WITHOUT ROWID;
