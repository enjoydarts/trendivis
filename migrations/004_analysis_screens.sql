CREATE TABLE analysis_saved_screens (
  market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 48),
  query_version TEXT NOT NULL,
  query_json TEXT NOT NULL CHECK (json_valid(query_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (market, name),
  CHECK (json_extract(query_json, '$.version') IS query_version)
) STRICT;
