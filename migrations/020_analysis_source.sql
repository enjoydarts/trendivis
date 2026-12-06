ALTER TABLE analysis_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'fixture'
  CHECK (source IN ('fixture', 'private'));

CREATE UNIQUE INDEX analysis_runs_publication_scope ON analysis_runs (source, market, sequence);

DROP INDEX analysis_runs_market_order;

CREATE INDEX analysis_runs_source_market_order
  ON analysis_runs (source, market, session_date DESC, input_cutoff_at DESC, sequence DESC);

CREATE TABLE analysis_publications_by_source (
  source TEXT NOT NULL DEFAULT 'fixture' CHECK (source IN ('fixture', 'private')),
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  run_sequence INTEGER NOT NULL,
  PRIMARY KEY (source, market),
  FOREIGN KEY (source, market, run_sequence) REFERENCES analysis_runs (source, market, sequence)
) STRICT;

INSERT INTO analysis_publications_by_source (source, market, run_sequence)
SELECT 'fixture', market, run_sequence FROM analysis_publications;

DROP TABLE analysis_publications;

ALTER TABLE analysis_publications_by_source RENAME TO analysis_publications;
