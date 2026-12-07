CREATE TABLE private_watchlist_digest_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  destination TEXT NOT NULL CHECK (destination IN ('discord_mock', 'discord', 'telegram', 'email', 'webhook')),
  slot_day TEXT NOT NULL CHECK (date(slot_day, '+0 days') IS slot_day),
  credential_version INTEGER NOT NULL CHECK (credential_version >= 0),
  activated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  member_count INTEGER NOT NULL CHECK (member_count BETWEEN 1 AND 100),
  status TEXT NOT NULL CHECK (status IN ('pending', 'leased', 'delivered', 'suppressed', 'failed', 'uncertain')),
  reason TEXT CHECK (reason IN (
    'stale', 'disabled', 'lease_expired', 'delivery_failed', 'delivery_retry', 'delivery_uncertain'
  )),
  created_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token TEXT,
  lease_expires_at TEXT,
  sending_at TEXT,
  delivered_at TEXT,
  remote_message_id TEXT CHECK (remote_message_id IS NULL OR length(remote_message_id) BETWEEN 1 AND 256),
  UNIQUE (destination, slot_day),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((status = 'leased') = (lease_token IS NOT NULL)),
  CHECK (sending_at IS NULL OR status = 'leased'),
  CHECK ((delivered_at IS NULL) = (remote_message_id IS NULL)),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL)),
  CHECK ((status = 'uncertain') = (reason IS 'delivery_uncertain')),
  CHECK (status <> 'suppressed' OR reason IS NOT NULL)
) STRICT;

CREATE INDEX private_watchlist_digest_dispatch
  ON private_watchlist_digest_batches (destination, status, available_at, id)
  WHERE status IN ('pending', 'leased');

CREATE INDEX private_watchlist_digest_journal
  ON private_watchlist_digest_batches (destination, id DESC);
