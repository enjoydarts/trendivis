ALTER TABLE private_watchlist_preparations ADD COLUMN input_version INTEGER NOT NULL DEFAULT 1
  CHECK (input_version IN (1, 2));

ALTER TABLE private_watchlist_preparation_parts ADD COLUMN observed_at TEXT;

ALTER TABLE private_watchlist_preparation_parts ADD COLUMN calendar_hash TEXT
  CHECK ((observed_at IS NULL) = (calendar_hash IS NULL)
    AND (observed_at IS NULL OR status = 'ready'));
