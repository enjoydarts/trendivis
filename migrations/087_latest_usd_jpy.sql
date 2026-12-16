CREATE TABLE insights_latest_usd_jpy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_slot INTEGER NOT NULL,
    rate REAL CHECK (rate > 0),
    quote_timestamp INTEGER,
    observed_at INTEGER,
    CHECK (
        (rate IS NULL AND quote_timestamp IS NULL AND observed_at IS NULL)
        OR (rate IS NOT NULL AND quote_timestamp IS NOT NULL AND observed_at IS NOT NULL)
    )
) STRICT;
