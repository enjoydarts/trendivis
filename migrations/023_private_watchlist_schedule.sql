CREATE TABLE private_watchlist_schedule (
  scan_id TEXT PRIMARY KEY REFERENCES market_daily_scans(id) ON DELETE CASCADE,
  session_date TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'preparing', 'queued', 'blocked')),
  available_at INTEGER NOT NULL,
  preparation_id TEXT REFERENCES private_watchlist_preparations(id),
  lease_token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reason TEXT,
  CHECK (status NOT IN ('preparing', 'queued') OR preparation_id IS NOT NULL),
  CHECK (status != 'waiting' OR preparation_id IS NULL),
  CHECK (lease_token IS NULL OR status IN ('waiting', 'preparing'))
) STRICT;

CREATE INDEX private_watchlist_schedule_due
  ON private_watchlist_schedule (available_at, scan_id) WHERE status IN ('waiting', 'preparing');
