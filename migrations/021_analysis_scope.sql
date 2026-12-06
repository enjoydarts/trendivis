ALTER TABLE analysis_runs ADD COLUMN scope TEXT NOT NULL DEFAULT 'default'
  CHECK (scope = 'default' OR (scope = 'watchlist' AND source = 'private'));

CREATE UNIQUE INDEX analysis_runs_scoped_publication
  ON analysis_runs (source, scope, market, sequence);

CREATE INDEX analysis_runs_source_scope_market_order
  ON analysis_runs (source, scope, market, session_date DESC, input_cutoff_at DESC, sequence DESC);

CREATE TABLE analysis_publications_by_scope (
  source TEXT NOT NULL DEFAULT 'fixture' CHECK (source IN ('fixture', 'private')),
  scope TEXT NOT NULL DEFAULT 'default'
    CHECK (scope = 'default' OR (scope = 'watchlist' AND source = 'private')),
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  run_sequence INTEGER NOT NULL,
  PRIMARY KEY (source, scope, market),
  FOREIGN KEY (source, scope, market, run_sequence)
    REFERENCES analysis_runs (source, scope, market, sequence)
) STRICT;

INSERT INTO analysis_publications_by_scope (source, scope, market, run_sequence)
SELECT source, 'default', market, run_sequence FROM analysis_publications;

DROP TABLE analysis_publications;

ALTER TABLE analysis_publications_by_scope RENAME TO analysis_publications;

DROP INDEX analysis_runs_publication_scope;

DROP INDEX analysis_runs_source_market_order;
