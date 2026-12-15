CREATE TABLE ai_connections (
  provider TEXT PRIMARY KEY CHECK (provider IN ('openai','anthropic','openrouter')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  synced_at TEXT
);
CREATE TABLE ai_models (
  provider TEXT NOT NULL REFERENCES ai_connections(provider),
  model TEXT NOT NULL,
  display_name TEXT NOT NULL,
  capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
  available INTEGER NOT NULL CHECK (available IN (0,1)),
  synced_at TEXT NOT NULL,
  PRIMARY KEY(provider, model)
);
CREATE TABLE ai_price_versions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  source_url TEXT NOT NULL,
  rates_json TEXT NOT NULL CHECK (json_valid(rates_json)),
  UNIQUE(provider, model, verified_at)
);
CREATE TABLE ai_task_settings (
  task TEXT PRIMARY KEY,
  provider TEXT NOT NULL REFERENCES ai_connections(provider),
  model TEXT NOT NULL,
  upstream_provider TEXT,
  max_output_tokens INTEGER NOT NULL CHECK(max_output_tokens BETWEEN 1 AND 8192),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE ai_input_snapshots (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  market TEXT NOT NULL,
  session TEXT NOT NULL,
  as_of TEXT NOT NULL,
  context_json TEXT NOT NULL CHECK(json_valid(context_json)),
  chart_json TEXT NOT NULL CHECK(json_valid(chart_json))
);
CREATE TABLE ai_market_runs (
  id TEXT PRIMARY KEY,
  snapshot_hash TEXT NOT NULL REFERENCES ai_input_snapshots(hash),
  owner TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  request_key TEXT,
  request_hash TEXT,
  parent_id TEXT REFERENCES ai_market_runs(id),
  settings_json TEXT CHECK(settings_json IS NULL OR json_valid(settings_json)),
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  lease_until TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','blocked','canceled')),
  error_code TEXT,
  UNIQUE(owner, request_key)
);
CREATE UNIQUE INDEX ai_runs_in_flight ON ai_market_runs(owner, cache_key) WHERE status IN ('queued','running');
CREATE INDEX ai_market_runs_history ON ai_market_runs(owner, requested_at DESC, id DESC);
CREATE TABLE ai_cached_request_keys (
  owner TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES ai_market_runs(id),
  PRIMARY KEY (owner, request_key)
);
CREATE INDEX ai_market_runs_subject ON ai_input_snapshots(market, subject, kind, session);
CREATE TABLE ai_market_results (
  run_id TEXT PRIMARY KEY REFERENCES ai_market_runs(id),
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  schema_version TEXT NOT NULL,
  published_at TEXT NOT NULL
);
CREATE TABLE ai_llm_calls (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ai_market_runs(id),
  attempt_no INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reported_model TEXT,
  request_id TEXT,
  response_id TEXT,
  upstream_provider TEXT,
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  latency_ms INTEGER,
  status TEXT NOT NULL,
  error_code TEXT,
  price_id TEXT REFERENCES ai_price_versions(id),
  usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)),
  cost_pico INTEGER CHECK(cost_pico IS NULL OR cost_pico >= 0),
  cost_basis TEXT NOT NULL CHECK(cost_basis IN ('unknown','provider_reported','calculated_from_usage','estimated')),
  UNIQUE(run_id, attempt_no)
);
CREATE INDEX ai_llm_calls_time ON ai_llm_calls(requested_at, provider, model);
CREATE TABLE ai_budget_policy (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  daily_pico INTEGER NOT NULL CHECK(daily_pico > 0),
  monthly_pico INTEGER NOT NULL CHECK(monthly_pico > 0),
  per_run_pico INTEGER NOT NULL CHECK(per_run_pico > 0),
  daily_calls INTEGER NOT NULL CHECK(daily_calls > 0),
  concurrent_calls INTEGER NOT NULL CHECK(concurrent_calls > 0)
);
CREATE TABLE ai_budget_holds (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ai_market_runs(id),
  day_jst TEXT NOT NULL,
  month_jst TEXT NOT NULL,
  amount_pico INTEGER NOT NULL CHECK(amount_pico >= 0),
  state TEXT NOT NULL CHECK(state IN ('reserved','settled','unknown'))
);
CREATE INDEX ai_budget_holds_day ON ai_budget_holds(day_jst);
CREATE INDEX ai_budget_holds_month ON ai_budget_holds(month_jst);
