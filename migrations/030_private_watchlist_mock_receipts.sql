CREATE TABLE private_watchlist_mock_receipts (
  alert_id INTEGER PRIMARY KEY REFERENCES private_watchlist_alerts (id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  delivered_at TEXT NOT NULL,
  message_json TEXT NOT NULL CHECK (json_valid(message_json))
) STRICT;
