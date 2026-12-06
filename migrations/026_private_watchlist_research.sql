CREATE TABLE private_research_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  monthly_limit INTEGER NOT NULL CHECK (monthly_limit BETWEEN 1 AND 155)
) STRICT;

INSERT INTO private_research_policy (id, enabled, monthly_limit) VALUES (1, 0, 50);

CREATE TABLE private_research_reviews (
  run_key TEXT NOT NULL REFERENCES analysis_runs (run_key) ON DELETE CASCADE,
  instrument_id TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  session_date TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
  research_day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  policy_status TEXT NOT NULL DEFAULT 'offline_mock' CHECK (policy_status = 'offline_mock'),
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  output_en_json TEXT NOT NULL CHECK (json_valid(output_en_json)),
  output_ja_json TEXT NOT NULL CHECK (json_valid(output_ja_json)),
  token_count INTEGER NOT NULL DEFAULT 0 CHECK (token_count = 0),
  cost_microusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_microusd = 0),
  PRIMARY KEY (instrument_id, session_date, strategy_version)
) STRICT;

CREATE INDEX private_research_reviews_day ON private_research_reviews (research_day);
CREATE INDEX private_research_reviews_run
  ON private_research_reviews (run_key, created_at DESC, instrument_id);
