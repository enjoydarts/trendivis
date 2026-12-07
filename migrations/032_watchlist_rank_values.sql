CREATE TABLE watchlist_rank_parts (
  run_key TEXT NOT NULL REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 799),
  artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
  input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
  input_count INTEGER NOT NULL CHECK (input_count BETWEEN 1 AND 5),
  PRIMARY KEY (run_key, part_index)
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_rank_inputs (
  run_key TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  current_relative REAL,
  current_return20 REAL,
  current_return60 REAL,
  prior_relative REAL,
  prior_return20 REAL,
  prior_return60 REAL,
  PRIMARY KEY (run_key, instrument_id),
  FOREIGN KEY (run_key, part_index) REFERENCES watchlist_rank_parts (run_key, part_index)
    ON DELETE CASCADE,
  CHECK ((current_return20 IS NULL) = (current_return60 IS NULL)),
  CHECK ((prior_return20 IS NULL) = (prior_return60 IS NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX watchlist_rank_inputs_part ON watchlist_rank_inputs (run_key, part_index, instrument_id);

CREATE TABLE watchlist_rank_materializations (
  run_key TEXT PRIMARY KEY REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  part_count INTEGER NOT NULL CHECK (part_count BETWEEN 1 AND 800)
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_rank_values (
  run_key TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  current_relative REAL CHECK (current_relative BETWEEN 0.0 AND 1.0),
  current_momentum REAL CHECK (current_momentum BETWEEN 0.0 AND 1.0),
  prior_relative REAL CHECK (prior_relative BETWEEN 0.0 AND 1.0),
  prior_momentum REAL CHECK (prior_momentum BETWEEN 0.0 AND 1.0),
  PRIMARY KEY (run_key, instrument_id),
  FOREIGN KEY (run_key) REFERENCES watchlist_rank_materializations (run_key) ON DELETE CASCADE,
  FOREIGN KEY (run_key, instrument_id) REFERENCES watchlist_rank_inputs (run_key, instrument_id)
    ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
