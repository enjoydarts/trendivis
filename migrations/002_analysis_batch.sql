CREATE TABLE analysis_runs (
  sequence INTEGER PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE,
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  session_date TEXT NOT NULL,
  input_manifest_hash TEXT NOT NULL,
  manifest_key TEXT,
  input_cutoff_at TEXT NOT NULL,
  feature_version TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  eligible_ids_json TEXT NOT NULL,
  eligible_count INTEGER NOT NULL CHECK (eligible_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'complete', 'partial', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_expires_at TEXT,
  completion_token TEXT,
  retry_after_at TEXT,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  failures_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  snapshot_key TEXT,
  snapshot_sha256 TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  heartbeat_at TEXT,
  finished_at TEXT,
  last_failed_at TEXT,
  published_at TEXT,
  CHECK (completed_count + failed_count <= eligible_count),
  CHECK (candidate_count BETWEEN 0 AND completed_count),
  CHECK (status != 'complete' OR (completed_count = eligible_count AND failed_count = 0)),
  CHECK ((status = 'active') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((snapshot_key IS NULL) = (snapshot_sha256 IS NULL)),
  CHECK (published_at IS NULL OR status = 'complete')
) STRICT;

CREATE INDEX analysis_runs_market_order
  ON analysis_runs (market, session_date DESC, input_cutoff_at DESC, sequence DESC);

CREATE TABLE analysis_publications (
  market TEXT PRIMARY KEY CHECK (market IN ('JP', 'US')),
  run_sequence INTEGER NOT NULL REFERENCES analysis_runs (sequence)
) STRICT;
