ALTER TABLE ai_price_versions ADD COLUMN upstream_provider TEXT;

CREATE INDEX ai_route_prices_latest
ON ai_price_versions (provider, model, upstream_provider, verified_at DESC);

UPDATE ai_connections SET enabled=0 WHERE provider!='openrouter';
UPDATE ai_task_settings SET enabled=0 WHERE provider!='openrouter';
INSERT OR IGNORE INTO ai_connections (provider, enabled) VALUES ('openrouter', 0);
