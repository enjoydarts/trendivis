CREATE TABLE analysis_research (
  review_key TEXT PRIMARY KEY,
  run_key TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('US', 'JP')),
  instrument_id TEXT NOT NULL,
  session_date TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  research_day TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'complete', 'failed')),
  created_at TEXT NOT NULL,
  available_at TEXT,
  output_json TEXT,
  simulated_tokens INTEGER NOT NULL DEFAULT 0,
  UNIQUE (instrument_id, session_date, strategy_version)
);

CREATE INDEX analysis_research_day ON analysis_research (research_day);
CREATE INDEX analysis_research_run ON analysis_research (run_key, instrument_id);
