CREATE TABLE analysis_retention (
  run_key TEXT PRIMARY KEY,
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  session_date TEXT NOT NULL,
  run_status TEXT NOT NULL CHECK (run_status IN ('complete', 'partial', 'failed')),
  was_published INTEGER NOT NULL CHECK (was_published IN (0, 1)),
  snapshot_references INTEGER NOT NULL CHECK (snapshot_references IN (0, 1)),
  research_count INTEGER NOT NULL CHECK (research_count >= 0),
  backtest_count INTEGER NOT NULL CHECK (backtest_count >= 0),
  requested_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TRIGGER analysis_retention_fence_runs BEFORE INSERT ON analysis_runs
WHEN EXISTS (SELECT 1 FROM analysis_retention WHERE run_key = NEW.run_key)
BEGIN SELECT RAISE(ABORT, 'fixture_run_purged'); END;

CREATE TRIGGER analysis_retention_fence_research BEFORE INSERT ON analysis_research
WHEN EXISTS (SELECT 1 FROM analysis_retention WHERE run_key = NEW.run_key)
BEGIN SELECT RAISE(ABORT, 'fixture_run_purged'); END;

CREATE TRIGGER analysis_retention_fence_backtests BEFORE INSERT ON analysis_backtests
WHEN EXISTS (SELECT 1 FROM analysis_retention WHERE run_key = NEW.run_key)
BEGIN SELECT RAISE(ABORT, 'fixture_run_purged'); END;
