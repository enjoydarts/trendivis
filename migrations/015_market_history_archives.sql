CREATE TABLE market_history_archives (
    instrument_id TEXT NOT NULL,
    session TEXT NOT NULL,
    revision TEXT NOT NULL,
    artifact_key TEXT NOT NULL,
    bar_offset INTEGER NOT NULL CHECK (bar_offset >= 0),
    revision_count INTEGER NOT NULL CHECK (revision_count > bar_offset),
    PRIMARY KEY (instrument_id, session, revision),
    FOREIGN KEY (instrument_id, session, revision)
        REFERENCES market_bar_revisions (instrument_id, session, revision)
);
