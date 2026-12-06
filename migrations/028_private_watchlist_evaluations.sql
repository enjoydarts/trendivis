CREATE TABLE private_watchlist_evaluations (
  event_id TEXT NOT NULL REFERENCES private_watchlist_signals (event_id) ON DELETE CASCADE,
  horizon INTEGER NOT NULL CHECK (horizon IN (1, 5, 20, 60)),
  calendar_coverage TEXT NOT NULL,
  entry_date TEXT,
  exit_date TEXT,
  due_at TEXT,
  lease_expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'unfilled', 'missing', 'censored')),
  outcome_json TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json)),
  artifact_key TEXT,
  evaluated_at TEXT,
  CHECK ((status = 'pending') = (evaluated_at IS NULL)),
  CHECK ((artifact_key IS NULL) = (evaluated_at IS NULL)),
  CHECK ((outcome_json IS NULL) = (evaluated_at IS NULL)),
  CHECK (lease_expires_at IS NULL OR (status = 'pending' AND due_at IS NOT NULL)),
  PRIMARY KEY (event_id, horizon)
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_evaluations_due
  ON private_watchlist_evaluations (due_at, event_id, horizon)
  WHERE status = 'pending' AND due_at IS NOT NULL;
