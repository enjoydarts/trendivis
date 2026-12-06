CREATE TABLE analysis_backtests (
  id TEXT PRIMARY KEY,
  run_key TEXT NOT NULL,
  as_of TEXT NOT NULL,
  configuration_json TEXT NOT NULL,
  artifact_key TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX analysis_backtests_run ON analysis_backtests (run_key, created_at DESC, id DESC);
