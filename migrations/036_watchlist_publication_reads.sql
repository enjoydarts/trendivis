CREATE TABLE watchlist_publication_parts (
  run_key TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
  research_ids_json TEXT NOT NULL CHECK (
    json_valid(research_ids_json) AND json_type(research_ids_json) = 'array'
    AND json_array_length(research_ids_json) <= 5
  ),
  PRIMARY KEY (run_key, part_index),
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_ranking_parts (run_key, part_index) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_publication_headers (
  run_key TEXT PRIMARY KEY REFERENCES watchlist_ranking_indexes (run_key) ON DELETE CASCADE,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  benchmark_json TEXT NOT NULL CHECK (json_valid(benchmark_json)),
  requested_count INTEGER NOT NULL,
  included_count INTEGER NOT NULL CHECK (included_count > 0),
  excluded_count INTEGER NOT NULL CHECK (excluded_count >= 0),
  research_ids_json TEXT NOT NULL CHECK (
    json_valid(research_ids_json) AND json_type(research_ids_json) = 'array'
    AND json_array_length(research_ids_json) <= 5
  ),
  CHECK (requested_count = included_count + excluded_count)
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_publication_exclusions (
  run_key TEXT NOT NULL REFERENCES watchlist_publication_headers (run_key) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position > 0),
  instrument_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_key, position),
  UNIQUE (run_key, instrument_id)
) STRICT, WITHOUT ROWID;
