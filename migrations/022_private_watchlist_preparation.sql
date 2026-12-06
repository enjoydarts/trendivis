CREATE TABLE private_watchlist_preparations (
  id TEXT PRIMARY KEY,
  session_date TEXT NOT NULL,
  input_cutoff_at TEXT NOT NULL,
  run_key TEXT REFERENCES analysis_runs(run_key) ON DELETE SET NULL
) STRICT;

CREATE INDEX private_watchlist_preparations_latest
  ON private_watchlist_preparations (input_cutoff_at DESC, id DESC);

CREATE INDEX private_watchlist_preparations_by_run
  ON private_watchlist_preparations (run_key) WHERE run_key IS NOT NULL;

CREATE TABLE private_watchlist_preparation_parts (
  preparation_id TEXT NOT NULL REFERENCES private_watchlist_preparations(id),
  position INTEGER NOT NULL CHECK (position >= 0),
  instrument_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'ready', 'excluded')),
  lease_token TEXT,
  lease_expires_at TEXT,
  artifact_hash TEXT,
  reason TEXT,
  PRIMARY KEY (preparation_id, position),
  UNIQUE (preparation_id, instrument_id),
  CHECK ((status = 'active') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((status = 'ready') = (artifact_hash IS NOT NULL)),
  CHECK ((status = 'excluded') = (reason IS NOT NULL))
) STRICT;
