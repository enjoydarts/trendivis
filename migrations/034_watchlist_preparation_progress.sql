CREATE TABLE private_watchlist_preparation_progress (
  preparation_id TEXT PRIMARY KEY REFERENCES private_watchlist_preparations (id) ON DELETE CASCADE,
  requested_count INTEGER NOT NULL CHECK (requested_count >= 0),
  ready_count INTEGER NOT NULL DEFAULT 0 CHECK (ready_count >= 0),
  excluded_count INTEGER NOT NULL DEFAULT 0 CHECK (excluded_count >= 0),
  CHECK (ready_count + excluded_count <= requested_count)
) STRICT, WITHOUT ROWID;

INSERT INTO private_watchlist_preparation_progress (preparation_id, requested_count, ready_count, excluded_count)
SELECT preparation_id, SUM(position > 0),
  SUM(position > 0 AND status = 'ready'), SUM(position > 0 AND status = 'excluded')
FROM private_watchlist_preparation_parts
GROUP BY preparation_id;

CREATE INDEX private_watchlist_preparation_unfinished
  ON private_watchlist_preparation_parts (preparation_id, position)
  WHERE status IN ('pending', 'active');

CREATE INDEX private_watchlist_preparation_active
  ON private_watchlist_preparation_parts (preparation_id, lease_expires_at)
  WHERE status = 'active';

CREATE INDEX private_watchlist_preparation_exclusions
  ON private_watchlist_preparation_parts (preparation_id, position)
  WHERE status = 'excluded' AND position > 0;
