CREATE TABLE private_watchlist_webhook_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  sharing_allowed INTEGER NOT NULL DEFAULT 0 CHECK (sharing_allowed IN (0, 1)),
  activated_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  credential_version INTEGER NOT NULL DEFAULT 0 CHECK (credential_version >= 0),
  daily_limit INTEGER NOT NULL DEFAULT 10 CHECK (daily_limit BETWEEN 1 AND 50),
  format_version INTEGER CHECK (format_version = 1),
  nonce BLOB CHECK (nonce IS NULL OR length(nonce) = 12),
  ciphertext BLOB,
  target_id TEXT CHECK (target_id IS NULL OR (
    length(target_id) BETWEEN 1 AND 64
    AND target_id NOT GLOB '*[^a-z0-9-]*'
    AND substr(target_id, 1, 1) GLOB '[a-z0-9]'
    AND substr(target_id, -1) GLOB '[a-z0-9]'
  )),
  rate_limited_until TEXT,
  CHECK ((nonce IS NULL) = (ciphertext IS NULL)),
  CHECK ((format_version IS NULL) = (ciphertext IS NULL)),
  CHECK ((target_id IS NULL) = (ciphertext IS NULL)),
  CHECK (enabled = 0 OR (sharing_allowed = 1 AND activated_at IS NOT NULL AND ciphertext IS NOT NULL))
) STRICT;

INSERT INTO private_watchlist_webhook_policy (id) VALUES (1);

CREATE TABLE private_watchlist_webhook_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES private_watchlist_signals (event_id) ON DELETE CASCADE,
  destination TEXT NOT NULL CHECK (destination = 'webhook'),
  first_run_key TEXT NOT NULL,
  first_published_at TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('bull', 'bear')),
  admission_day TEXT NOT NULL,
  admitted INTEGER NOT NULL CHECK (admitted IN (0, 1)),
  cooldown_until_date TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'suppressed', 'leased', 'delivered', 'failed', 'uncertain')),
  reason TEXT CHECK (reason IN (
    'stale', 'not_ranked', 'not_strong', 'conflict', 'cooldown', 'daily_limit',
    'calendar_unavailable', 'publication_unavailable', 'disabled', 'delivery_retry',
    'delivery_failed', 'lease_expired', 'delivery_uncertain'
  )),
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  created_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token TEXT,
  lease_expires_at TEXT,
  sending_at TEXT,
  delivered_at TEXT,
  remote_message_id TEXT CHECK (remote_message_id IS NULL OR
    (length(remote_message_id) = 64 AND remote_message_id NOT GLOB '*[^0-9a-f]*')),
  UNIQUE (event_id, destination),
  CHECK ((status = 'leased') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK (sending_at IS NULL OR status = 'leased'),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL AND remote_message_id IS NOT NULL)),
  CHECK ((delivered_at IS NULL) = (remote_message_id IS NULL)),
  CHECK ((status = 'uncertain') = (reason IS 'delivery_uncertain')),
  CHECK (status = 'suppressed' OR admitted = 1),
  CHECK (status <> 'suppressed' OR reason IS NOT NULL),
  CHECK ((admitted = 1) = (cooldown_until_date IS NOT NULL AND payload_json IS NOT NULL))
) STRICT;

CREATE INDEX private_watchlist_webhook_daily
  ON private_watchlist_webhook_alerts (destination, admission_day) WHERE admitted = 1;
CREATE INDEX private_watchlist_webhook_cooldown
  ON private_watchlist_webhook_alerts (destination, instrument_id, strategy_id, direction, cooldown_until_date)
  WHERE admitted = 1;
CREATE INDEX private_watchlist_webhook_dispatch
  ON private_watchlist_webhook_alerts (destination, status, available_at, id)
  WHERE status IN ('pending', 'leased');
