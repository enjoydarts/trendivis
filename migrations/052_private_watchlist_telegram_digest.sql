ALTER TABLE private_watchlist_telegram_policy ADD COLUMN cadence TEXT NOT NULL DEFAULT 'immediate'
  CHECK (cadence IN ('immediate', 'daily_digest'));

ALTER TABLE private_watchlist_telegram_alerts ADD COLUMN digest_day TEXT
  CHECK (digest_day IS NULL OR (admitted = 1 AND date(digest_day, '+0 days') IS digest_day));

ALTER TABLE private_watchlist_telegram_alerts ADD COLUMN digest_id INTEGER REFERENCES private_watchlist_digest_batches (id)
  CHECK (digest_id IS NULL OR digest_day IS NOT NULL);

CREATE INDEX private_watchlist_telegram_alerts_digest_slot
  ON private_watchlist_telegram_alerts (digest_day, status, id) WHERE digest_day IS NOT NULL;

CREATE INDEX private_watchlist_telegram_alerts_digest_members
  ON private_watchlist_telegram_alerts (digest_id) WHERE digest_id IS NOT NULL;
