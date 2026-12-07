CREATE TABLE private_analysis_retention_tombstones (
  run_key TEXT PRIMARY KEY CHECK (length(run_key) = 64 AND run_key NOT GLOB '*[^0-9a-f]*'),
  scope TEXT NOT NULL CHECK (scope IN ('default', 'watchlist')),
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  session_date TEXT NOT NULL CHECK (date(session_date, '+0 days') IS session_date),
  instrument_hash TEXT CHECK (instrument_hash IS NULL OR
    (length(instrument_hash) = 64 AND instrument_hash NOT GLOB '*[^0-9a-f]*')),
  run_sequence INTEGER NOT NULL,
  run_status TEXT NOT NULL CHECK (run_status IN ('failed', 'partial')),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  finished_at TEXT,
  preview_hash TEXT NOT NULL CHECK (length(preview_hash) = 64 AND preview_hash NOT GLOB '*[^0-9a-f]*'),
  covered INTEGER NOT NULL CHECK (covered IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'metadata_only')),
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  sweep_after_key TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  cleaned_keys INTEGER NOT NULL DEFAULT 0 CHECK (cleaned_keys >= 0),
  guarded_keys INTEGER NOT NULL DEFAULT 0 CHECK (guarded_keys >= 0 AND guarded_keys <= cleaned_keys),
  last_error INTEGER NOT NULL DEFAULT 0 CHECK (last_error IN (0, 1)),
  CHECK (scope <> 'watchlist' OR market = 'JP'),
  CHECK ((scope = 'default') = (instrument_hash IS NOT NULL)),
  CHECK ((covered = 0) = (state = 'metadata_only')),
  CHECK ((state = 'pending') = (completed_at IS NULL)),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK (lease_token IS NULL OR state = 'pending')
) STRICT, WITHOUT ROWID;

CREATE TABLE private_analysis_retention_guards (
  run_key TEXT NOT NULL REFERENCES private_analysis_retention_tombstones (run_key),
  artifact_key TEXT NOT NULL,
  PRIMARY KEY (run_key, artifact_key)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER private_analysis_retention_fence_runs
BEFORE INSERT ON analysis_runs
WHEN NEW.source = 'private' AND EXISTS (
  SELECT 1 FROM private_analysis_retention_tombstones WHERE run_key = NEW.run_key
)
BEGIN
  SELECT RAISE(ABORT, 'private_run_purged');
END;

CREATE TRIGGER private_analysis_retention_preserve_confirmation
BEFORE UPDATE ON private_analysis_retention_tombstones
WHEN NEW.run_key IS NOT OLD.run_key
  OR NEW.scope IS NOT OLD.scope
  OR NEW.market IS NOT OLD.market
  OR NEW.session_date IS NOT OLD.session_date
  OR NEW.instrument_hash IS NOT OLD.instrument_hash
  OR NEW.run_sequence IS NOT OLD.run_sequence
  OR NEW.run_status IS NOT OLD.run_status
  OR NEW.attempts IS NOT OLD.attempts
  OR NEW.finished_at IS NOT OLD.finished_at
  OR NEW.preview_hash IS NOT OLD.preview_hash
  OR NEW.covered IS NOT OLD.covered
  OR NEW.requested_at IS NOT OLD.requested_at
  OR OLD.state <> 'pending'
  OR NEW.cleaned_keys < OLD.cleaned_keys
  OR NEW.guarded_keys < OLD.guarded_keys
  OR (OLD.sweep_after_key IS NOT NULL AND
    (NEW.sweep_after_key IS NULL OR NEW.sweep_after_key < OLD.sweep_after_key))
BEGIN
  SELECT RAISE(ABORT, 'private_retention_immutable');
END;
