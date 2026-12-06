ALTER TABLE market_jquants_pages
    ADD COLUMN symbols_indexed INTEGER NOT NULL DEFAULT 0 CHECK (symbols_indexed IN (0, 1));

ALTER TABLE market_jquants_pages
    ADD COLUMN index_repair_failures INTEGER NOT NULL DEFAULT 0 CHECK (index_repair_failures >= 0);

CREATE INDEX market_jquants_pages_pending_index
    ON market_jquants_pages (index_repair_failures, session_date DESC, job_id, phase, ordinal)
    WHERE symbols_indexed = 0;

CREATE TABLE market_jquants_master_entries (
    job_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase = 'master'),
    ordinal INTEGER NOT NULL,
    code TEXT NOT NULL CHECK (code GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][0-9]'),
    instrument_json TEXT CHECK (instrument_json IS NULL OR json_type(instrument_json) = 'object'),
    PRIMARY KEY (job_id, code),
    FOREIGN KEY (job_id, phase, ordinal) REFERENCES market_jquants_pages (job_id, phase, ordinal)
        ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX market_jquants_master_entries_code ON market_jquants_master_entries (code, job_id);

CREATE TABLE market_jquants_price_entries (
    job_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase = 'prices'),
    ordinal INTEGER NOT NULL,
    code TEXT NOT NULL CHECK (code GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][0-9]'),
    revision TEXT NOT NULL CHECK (length(revision) > 0),
    item_offset INTEGER NOT NULL CHECK (item_offset >= 0),
    PRIMARY KEY (job_id, code),
    FOREIGN KEY (job_id, phase, ordinal) REFERENCES market_jquants_pages (job_id, phase, ordinal)
        ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX market_jquants_price_entries_code ON market_jquants_price_entries (code, job_id);
