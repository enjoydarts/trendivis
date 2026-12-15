UPDATE ai_task_settings SET upstream_provider='auto' WHERE provider='openrouter';

INSERT OR IGNORE INTO market_data_llm_permissions
  (dataset, recipient, upstream_provider, verified_at, evidence)
SELECT dataset, 'openrouter', 'auto', strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'Owner enabled OpenRouter automatic routing for approved market datasets'
FROM market_data_capabilities
WHERE external_llm_allowed='available'
  AND dataset IN ('jp-equity','us-equity','jp-index','us-index');
