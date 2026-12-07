CREATE TABLE private_watchlist_cohorts (
  id TEXT PRIMARY KEY CHECK (length(id) = 64 AND id NOT GLOB '*[^a-f0-9]*'),
  created_at TEXT NOT NULL,
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  event_count INTEGER NOT NULL CHECK (event_count BETWEEN 0 AND 5000),
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64 AND source_hash NOT GLOB '*[^a-f0-9]*'),
  source_key TEXT NOT NULL,
  report_key TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX private_watchlist_cohorts_created
  ON private_watchlist_cohorts (created_at DESC, id DESC);

CREATE INDEX private_watchlist_signals_direction_publication
  ON private_watchlist_signals (json_extract(event_json, '$.direction'), first_published_at, event_id);
