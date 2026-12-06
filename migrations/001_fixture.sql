CREATE TABLE instruments (
  id TEXT PRIMARY KEY NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('US', 'JP')),
  symbol TEXT NOT NULL,
  data_json TEXT NOT NULL,
  UNIQUE (market, symbol)
);

CREATE TABLE manifests (
  instrument_id TEXT NOT NULL REFERENCES instruments(id),
  year INTEGER NOT NULL,
  revision TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (instrument_id, year, revision)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('US', 'JP')),
  revision TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  session TEXT NOT NULL,
  status_json TEXT NOT NULL,
  run_json TEXT NOT NULL,
  UNIQUE (market, revision, rule_version, session)
);

CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('scan', 'outcome')),
  status TEXT NOT NULL CHECK (status = 'complete'),
  UNIQUE (run_id, kind)
);

CREATE TABLE signals (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  instrument_id TEXT NOT NULL REFERENCES instruments(id),
  session TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
  rule_version TEXT NOT NULL,
  revision TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  strong INTEGER NOT NULL CHECK (strong IN (0, 1)),
  data_json TEXT NOT NULL,
  UNIQUE (instrument_id, session, direction, rule_version, revision)
);

CREATE INDEX signals_rank ON signals (session DESC, score DESC, id);

CREATE TABLE outcomes (
  signal_id TEXT NOT NULL REFERENCES signals(id),
  horizon INTEGER NOT NULL CHECK (horizon IN (1, 5, 20, 60)),
  revision TEXT NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (signal_id, horizon, revision)
);

CREATE TABLE backtests (
  id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
  result_json TEXT NOT NULL
);
