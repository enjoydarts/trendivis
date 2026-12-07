CREATE TABLE watchlist_ranking_parts (
  run_key TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK (
    length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^a-f0-9]*'
  ),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 0 AND 5),
  PRIMARY KEY (run_key, part_index),
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_ranked_parts (run_key, part_index) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_ranking_rows (
  run_key TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  sort_id TEXT NOT NULL,
  score REAL NOT NULL CHECK (score BETWEEN 0 AND 100),
  direction TEXT NOT NULL CHECK (direction IN ('bull', 'bear', 'conflict')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  rank INTEGER CHECK (rank > 0),
  PRIMARY KEY (run_key, instrument_id),
  FOREIGN KEY (run_key, instrument_id)
    REFERENCES watchlist_rank_inputs (run_key, instrument_id) ON DELETE CASCADE,
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_ranking_parts (run_key, part_index) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX watchlist_ranking_part_members ON watchlist_ranking_rows (run_key, part_index);
CREATE UNIQUE INDEX watchlist_ranking_order
  ON watchlist_ranking_rows (run_key, rank) WHERE rank IS NOT NULL;
CREATE INDEX watchlist_ranking_by_direction
  ON watchlist_ranking_rows (run_key, direction, rank) WHERE rank IS NOT NULL;

CREATE TABLE watchlist_ranking_indexes (
  run_key TEXT PRIMARY KEY REFERENCES watchlist_rank_materializations (run_key) ON DELETE CASCADE,
  part_count INTEGER NOT NULL CHECK (part_count BETWEEN 1 AND 800),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 0 AND 4000)
) STRICT, WITHOUT ROWID;
