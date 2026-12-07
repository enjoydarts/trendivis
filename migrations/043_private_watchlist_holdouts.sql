CREATE TABLE private_watchlist_publication_witnesses (
  run_key TEXT PRIMARY KEY REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  published_at TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  witnessed_at TEXT NOT NULL CHECK (
    strftime('%Y-%m-%dT%H:%M:%fZ', witnessed_at) IS witnessed_at AND witnessed_at >= published_at
  )
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_signals_first_run_witness
  ON private_watchlist_signals (first_run_key, first_published_at, first_input_manifest_hash);

CREATE INDEX analysis_runs_private_watchlist_witness
  ON analysis_runs (published_at DESC, run_key)
  WHERE source = 'private' AND scope = 'watchlist' AND market = 'JP' AND status = 'complete';

CREATE TABLE private_watchlist_outcome_witnesses (
  event_id TEXT NOT NULL,
  horizon INTEGER NOT NULL CHECK (horizon IN (1, 5, 20, 60)),
  entry_date TEXT NOT NULL,
  exit_date TEXT NOT NULL,
  due_at TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'unfilled', 'missing', 'censored')),
  artifact_key TEXT NOT NULL,
  outcome_json TEXT NOT NULL CHECK (json_valid(outcome_json)),
  calendar_coverage TEXT NOT NULL,
  witnessed_at TEXT NOT NULL CHECK (
    strftime('%Y-%m-%dT%H:%M:%fZ', witnessed_at) IS witnessed_at
    AND witnessed_at >= evaluated_at AND witnessed_at >= due_at
  ),
  PRIMARY KEY (event_id, horizon),
  FOREIGN KEY (event_id, horizon) REFERENCES private_watchlist_evaluations (event_id, horizon) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_evaluations_witness
  ON private_watchlist_evaluations (evaluated_at DESC, event_id, horizon)
  WHERE status != 'pending' AND evaluated_at IS NOT NULL;

CREATE TABLE private_watchlist_holdouts (
  id TEXT PRIMARY KEY CHECK (length(id) = 64 AND id NOT GLOB '*[^a-f0-9]*'),
  parent_id TEXT NOT NULL REFERENCES private_watchlist_cohorts (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64 AND source_hash NOT GLOB '*[^a-f0-9]*'),
  report_key TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_holdouts_parent ON private_watchlist_holdouts (parent_id, created_at DESC, id DESC);
