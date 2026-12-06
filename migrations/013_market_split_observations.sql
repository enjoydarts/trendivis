CREATE TABLE market_split_revisions (
    instrument_id TEXT NOT NULL REFERENCES market_instruments (instrument_id),
    revision TEXT NOT NULL,
    from_session TEXT NOT NULL,
    to_session TEXT NOT NULL CHECK (from_session <= to_session),
    events_json TEXT NOT NULL CHECK (json_type(events_json) = 'array'),
    PRIMARY KEY (instrument_id, revision)
) STRICT;

CREATE TABLE market_split_observations (
    observation_order INTEGER PRIMARY KEY,
    instrument_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    FOREIGN KEY (instrument_id, revision) REFERENCES market_split_revisions (instrument_id, revision)
) STRICT;

CREATE INDEX market_split_observations_by_time
    ON market_split_observations (instrument_id, observed_at DESC, observation_order DESC);
