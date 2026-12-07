CREATE TABLE market_jquants_backfill_previews (
    preview_id TEXT PRIMARY KEY NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    from_session TEXT NOT NULL,
    to_session TEXT NOT NULL CHECK (to_session >= from_session),
    latest_ready_session TEXT NOT NULL CHECK (latest_ready_session > to_session),
    session_dates_json TEXT NOT NULL CHECK (json_type(session_dates_json) = 'array'),
    session_count INTEGER NOT NULL CHECK (session_count BETWEEN 1 AND 1306 AND session_count = json_array_length(session_dates_json)),
    calendar_source TEXT NOT NULL,
    calendar_hash TEXT NOT NULL CHECK (length(calendar_hash) = 64),
    coverage_from TEXT NOT NULL,
    coverage_to TEXT NOT NULL,
    existing_scan_count INTEGER NOT NULL CHECK (existing_scan_count BETWEEN 0 AND session_count),
    existing_complete_count INTEGER NOT NULL CHECK (existing_complete_count BETWEEN 0 AND existing_scan_count),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;

CREATE INDEX market_jquants_backfill_preview_expiry ON market_jquants_backfill_previews (expires_at);

CREATE TABLE market_jquants_backfill_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    preview_id TEXT NOT NULL UNIQUE REFERENCES market_jquants_backfill_previews (preview_id),
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    status TEXT NOT NULL CHECK (status IN ('paused', 'running', 'complete', 'partial', 'failed')),
    cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0 AND cursor <= session_count),
    session_count INTEGER NOT NULL CHECK (session_count BETWEEN 1 AND 1306),
    available_at INTEGER NOT NULL CHECK (available_at >= 0),
    wait_reason TEXT CHECK (wait_reason IN ('budget', 'daily_priority', 'scan_pending')),
    lease_token TEXT,
    lease_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
    CHECK (lease_token IS NULL OR status = 'running'),
    CHECK ((status IN ('complete', 'partial', 'failed')) = (finished_at IS NOT NULL)),
    CHECK (finished_at IS NULL OR cursor = session_count)
) STRICT;

CREATE UNIQUE INDEX market_jquants_backfill_one_open ON market_jquants_backfill_runs (mode)
    WHERE status IN ('paused', 'running');

CREATE INDEX market_jquants_backfill_ready ON market_jquants_backfill_runs (mode, available_at, run_id)
    WHERE status = 'running';

CREATE TABLE market_jquants_backfill_dates (
    run_id TEXT NOT NULL REFERENCES market_jquants_backfill_runs (run_id),
    ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 1305),
    session_date TEXT NOT NULL,
    job_id TEXT REFERENCES market_daily_scans (id),
    PRIMARY KEY (run_id, ordinal),
    UNIQUE (run_id, session_date)
) STRICT, WITHOUT ROWID;

CREATE INDEX market_jquants_backfill_dates_job ON market_jquants_backfill_dates (job_id)
    WHERE job_id IS NOT NULL;

CREATE TABLE market_jquants_backfill_jobs (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES market_daily_scans (id),
    run_id TEXT NOT NULL,
    session_date TEXT NOT NULL,
    FOREIGN KEY (run_id, session_date) REFERENCES market_jquants_backfill_dates (run_id, session_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE market_jquants_request_slots (
    id INTEGER PRIMARY KEY,
    acquired_at INTEGER NOT NULL CHECK (acquired_at >= 0)
) STRICT;

CREATE INDEX market_jquants_request_slots_age ON market_jquants_request_slots (acquired_at);
