CREATE TABLE market_csv_datasets (
    dataset_id TEXT PRIMARY KEY NOT NULL,
    metadata_json TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0)
) STRICT;

CREATE TABLE market_csv_instruments (
    instrument_id TEXT PRIMARY KEY NOT NULL,
    dataset_id TEXT NOT NULL REFERENCES market_csv_datasets (dataset_id),
    market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
    symbol TEXT NOT NULL,
    UNIQUE (dataset_id, symbol)
) STRICT;

CREATE INDEX market_csv_instruments_search ON market_csv_instruments (market, symbol, instrument_id);

CREATE TABLE market_csv_previews (
    preview_id TEXT PRIMARY KEY NOT NULL,
    dataset_id TEXT NOT NULL,
    policy_version INTEGER NOT NULL,
    raw_sha256 TEXT NOT NULL,
    normalized_sha256 TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 0),
    row_count INTEGER NOT NULL CHECK (row_count > 0),
    symbol_count INTEGER NOT NULL CHECK (symbol_count > 0 AND symbol_count <= row_count),
    first_date TEXT NOT NULL,
    last_date TEXT NOT NULL CHECK (last_date >= first_date),
    new_count INTEGER NOT NULL CHECK (new_count >= 0),
    unchanged_count INTEGER NOT NULL CHECK (unchanged_count >= 0),
    corrected_count INTEGER NOT NULL CHECK (corrected_count >= 0),
    expires_at TEXT NOT NULL,
    CHECK (row_count = new_count + unchanged_count + corrected_count)
) STRICT;

CREATE INDEX market_csv_preview_expiry ON market_csv_previews (expires_at);

CREATE TABLE market_csv_imports (
    import_order INTEGER PRIMARY KEY,
    import_id TEXT NOT NULL UNIQUE,
    preview_id TEXT NOT NULL UNIQUE REFERENCES market_csv_previews (preview_id),
    dataset_id TEXT NOT NULL,
    committed_at TEXT NOT NULL,
    allow_corrections INTEGER NOT NULL CHECK (allow_corrections IN (0, 1)),
    instrument_ids_json TEXT NOT NULL,
    artifact_hash TEXT
) STRICT;

CREATE TABLE market_csv_revisions (
    instrument_id TEXT NOT NULL REFERENCES market_csv_instruments (instrument_id),
    session TEXT NOT NULL,
    revision TEXT NOT NULL,
    first_import_id TEXT NOT NULL REFERENCES market_csv_imports (import_id),
    bar_offset INTEGER NOT NULL CHECK (bar_offset >= 0),
    first_available_at TEXT NOT NULL,
    PRIMARY KEY (instrument_id, session, revision)
) STRICT;

CREATE TABLE market_csv_observations (
    instrument_id TEXT NOT NULL,
    session TEXT NOT NULL,
    import_id TEXT NOT NULL REFERENCES market_csv_imports (import_id),
    revision TEXT NOT NULL,
    bar_offset INTEGER NOT NULL CHECK (bar_offset >= 0),
    PRIMARY KEY (instrument_id, session, import_id),
    FOREIGN KEY (instrument_id, session, revision)
        REFERENCES market_csv_revisions (instrument_id, session, revision)
) STRICT;

CREATE TABLE market_csv_heads (
    instrument_id TEXT NOT NULL,
    session TEXT NOT NULL,
    import_id TEXT NOT NULL,
    PRIMARY KEY (instrument_id, session),
    FOREIGN KEY (instrument_id, session, import_id)
        REFERENCES market_csv_observations (instrument_id, session, import_id)
) STRICT;

CREATE INDEX market_csv_observations_import ON market_csv_observations (import_id);
