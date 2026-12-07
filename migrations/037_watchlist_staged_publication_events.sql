CREATE TABLE watchlist_staged_event_parts (
  run_key TEXT NOT NULL,
  part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 799),
  artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
  event_sha256 TEXT NOT NULL CHECK (length(event_sha256) = 64),
  event_count INTEGER NOT NULL CHECK (event_count >= 0),
  PRIMARY KEY (run_key, part_index),
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_publication_parts (run_key, part_index) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE watchlist_staged_events (
  run_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  instrument_id TEXT NOT NULL,
  event_json TEXT NOT NULL CHECK (json_valid(event_json)),
  PRIMARY KEY (run_key, event_id),
  FOREIGN KEY (run_key, part_index)
    REFERENCES watchlist_staged_event_parts (run_key, part_index) ON DELETE CASCADE,
  FOREIGN KEY (run_key, instrument_id)
    REFERENCES watchlist_rank_inputs (run_key, instrument_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX watchlist_staged_events_part ON watchlist_staged_events (run_key, part_index);

CREATE TABLE private_watchlist_outcome_entries (
  run_key TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (run_key, instrument_id, event_id),
  UNIQUE (run_key, event_id),
  FOREIGN KEY (run_key, event_id)
    REFERENCES private_watchlist_run_signals (run_key, event_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

INSERT INTO private_watchlist_outcome_entries (run_key, instrument_id, event_id)
SELECT link.run_key, signal.instrument_id, link.event_id
FROM private_watchlist_run_signals AS link
JOIN private_watchlist_signals AS signal ON signal.event_id = link.event_id;
