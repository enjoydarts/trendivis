CREATE TABLE market_topix_backfill_previews (
    preview_id TEXT PRIMARY KEY NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    kind TEXT NOT NULL CHECK (kind IN ('bootstrap', 'roll_forward', 'repair')),
    anchor_session TEXT NOT NULL,
    calendar_hash TEXT NOT NULL CHECK (length(calendar_hash) = 64),
    session_dates_json TEXT NOT NULL CHECK (json_type(session_dates_json) = 'array' AND json_array_length(session_dates_json) = 301),
    windows_json TEXT NOT NULL CHECK (json_type(windows_json) = 'array'),
    window_count INTEGER NOT NULL CHECK (window_count BETWEEN 0 AND 301 AND json_array_length(windows_json) = window_count),
    known_session_count INTEGER NOT NULL CHECK (known_session_count BETWEEN 0 AND 301),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;

CREATE INDEX market_topix_backfill_preview_expiry ON market_topix_backfill_previews (expires_at);

CREATE TABLE market_topix_backfill_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    preview_id TEXT NOT NULL UNIQUE REFERENCES market_topix_backfill_previews (preview_id),
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    status TEXT NOT NULL CHECK (status IN ('paused', 'running', 'complete', 'partial', 'failed')),
    cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor BETWEEN 0 AND window_count),
    window_count INTEGER NOT NULL CHECK (window_count BETWEEN 0 AND 301),
    lease_token TEXT,
    lease_expires_at INTEGER,
    available_at INTEGER NOT NULL CHECK (available_at >= 0),
    wait_reason TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
    CHECK (lease_token IS NULL OR status = 'running'),
    CHECK ((status IN ('complete', 'partial', 'failed')) = (finished_at IS NOT NULL)),
    CHECK (finished_at IS NULL OR cursor = window_count)
) STRICT;

CREATE UNIQUE INDEX market_topix_backfill_one_open ON market_topix_backfill_runs (mode)
    WHERE status IN ('paused', 'running');

CREATE INDEX market_topix_backfill_ready ON market_topix_backfill_runs (mode, available_at, run_id)
    WHERE status = 'running';

CREATE TABLE market_topix_backfill_windows (
    run_id TEXT NOT NULL REFERENCES market_topix_backfill_runs (run_id),
    ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 300),
    from_session TEXT NOT NULL,
    to_session TEXT NOT NULL CHECK (to_session >= from_session AND substr(to_session,1,7) = substr(from_session,1,7)),
    session_dates_json TEXT NOT NULL CHECK (json_type(session_dates_json) = 'array' AND json_array_length(session_dates_json) BETWEEN 1 AND 31),
    verify_only INTEGER NOT NULL CHECK (verify_only IN (0, 1)),
    import_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'imported', 'complete', 'missing', 'failed')),
    received_dates_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(received_dates_json) = 'array'),
    verified_dates_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(verified_dates_json) = 'array'),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    reason TEXT,
    last_action_token TEXT,
    PRIMARY KEY (run_id, ordinal),
    CHECK (verify_only = 0 OR status <> 'pending')
) STRICT, WITHOUT ROWID;
