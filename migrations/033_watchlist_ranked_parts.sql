CREATE TABLE watchlist_ranked_parts (
  run_key TEXT NOT NULL REFERENCES watchlist_rank_materializations (run_key) ON DELETE CASCADE,
  part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 799),
  receipt_sha256 TEXT NOT NULL
    CHECK (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^a-f0-9]*'),
  artifact_sha256 TEXT NOT NULL
    CHECK (length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^a-f0-9]*'),
  PRIMARY KEY (run_key, part_index),
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_rank_parts (run_key, part_index) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
