CREATE TABLE watchlist_webhook_receipts (
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 9 AND 300),
  event_id TEXT NOT NULL CHECK (length(event_id) = 64 AND event_id NOT GLOB '*[^0-9a-f]*'),
  receipt TEXT NOT NULL CHECK (length(receipt) = 64 AND receipt NOT GLOB '*[^0-9a-f]*'),
  body_json TEXT NOT NULL CHECK (
    length(CAST(body_json AS BLOB)) BETWEEN 2 AND 8192 AND json_valid(body_json) AND json_type(body_json) = 'object'
  ),
  accepted_at TEXT NOT NULL CHECK (length(accepted_at) = 24),
  PRIMARY KEY (issuer, event_id)
) STRICT, WITHOUT ROWID;
