CREATE TABLE market_instruments (
    instrument_id TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
    market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
    symbol TEXT NOT NULL,
    instrument_json TEXT NOT NULL,
    observed_at TEXT NOT NULL
);

CREATE TABLE market_import_jobs (
    job_order INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    instrument_id TEXT NOT NULL REFERENCES market_instruments (instrument_id),
    instrument_json TEXT NOT NULL,
    from_session TEXT NOT NULL,
    to_session TEXT NOT NULL,
    request_count INTEGER NOT NULL CHECK (request_count >= 0),
    observed_at TEXT NOT NULL,
    received INTEGER NOT NULL CHECK (received >= 0),
    stored INTEGER NOT NULL DEFAULT 0 CHECK (stored >= 0 AND stored <= received),
    artifact_key TEXT
);

CREATE INDEX market_latest_imports
    ON market_import_jobs (instrument_id, observed_at DESC, job_order DESC)
    WHERE received > 0;

CREATE TABLE market_bar_revisions (
    instrument_id TEXT NOT NULL REFERENCES market_instruments (instrument_id),
    session TEXT NOT NULL,
    revision TEXT NOT NULL,
    import_id TEXT NOT NULL REFERENCES market_import_jobs (id),
    bar_offset INTEGER NOT NULL CHECK (bar_offset >= 0),
    first_available_at TEXT NOT NULL,
    PRIMARY KEY (instrument_id, session, revision)
);

CREATE INDEX market_revisions_by_import ON market_bar_revisions (import_id);

CREATE TABLE market_bar_observations (
    instrument_id TEXT NOT NULL,
    session TEXT NOT NULL,
    revision TEXT NOT NULL,
    job_order INTEGER NOT NULL REFERENCES market_import_jobs (job_order),
    response_offset INTEGER NOT NULL CHECK (response_offset >= 0),
    available_at TEXT NOT NULL,
    PRIMARY KEY (instrument_id, session, job_order, revision),
    FOREIGN KEY (instrument_id, session, revision)
        REFERENCES market_bar_revisions (instrument_id, session, revision)
);
