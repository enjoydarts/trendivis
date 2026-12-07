CREATE TABLE market_split_coverage_confirmations (
    observation_order INTEGER PRIMARY KEY REFERENCES market_split_observations (observation_order)
        ON DELETE CASCADE,
    confirmed_at TEXT NOT NULL CHECK (
        strftime('%Y-%m-%dT%H:%M:%fZ', confirmed_at) IS confirmed_at
    )
) STRICT, WITHOUT ROWID;
