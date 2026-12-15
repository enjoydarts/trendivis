-- Private owner preference for sending supported market datasets to OpenRouter.
-- This records the owner's consent, not a third-party license verification.
CREATE TABLE ai_market_data_sharing (
  id TEXT PRIMARY KEY CHECK (id = 'owner'),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL
);
