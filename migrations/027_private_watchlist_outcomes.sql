CREATE TABLE private_watchlist_signals (
  event_id TEXT PRIMARY KEY,
  instrument_id TEXT NOT NULL,
  first_run_key TEXT NOT NULL,
  first_published_at TEXT NOT NULL,
  event_json TEXT NOT NULL CHECK (json_valid(event_json)),
  first_input_manifest_hash TEXT NOT NULL,
  first_session_date TEXT NOT NULL
) STRICT;

CREATE INDEX private_watchlist_signals_publication
  ON private_watchlist_signals (first_published_at, event_id);

CREATE TABLE private_watchlist_run_signals (
  run_key TEXT NOT NULL REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES private_watchlist_signals (event_id) ON DELETE CASCADE,
  PRIMARY KEY (run_key, event_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_run_signals_event
  ON private_watchlist_run_signals (event_id, run_key);
