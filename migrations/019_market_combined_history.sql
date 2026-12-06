CREATE VIEW market_jquants_completed_scans AS
    SELECT scan.id, scan.session_date,
        strftime('%Y-%m-%dT%H:%M:%fZ', scan.available_at / 1000.0, 'unixepoch') AS completed_at
    FROM market_daily_scans AS scan
    WHERE scan.mode = 'live' AND scan.exchange = 'JP' AND scan.provider = 'jquants'
        AND scan.status = 'complete'
        AND EXISTS (
            SELECT 1 FROM market_jquants_pages
            WHERE job_id = scan.id AND phase = 'master' AND next_cursor IS NULL
        )
        AND EXISTS (
            SELECT 1 FROM market_jquants_pages
            WHERE job_id = scan.id AND phase = 'prices' AND next_cursor IS NULL
        )
        AND NOT EXISTS (
            SELECT 1 FROM market_jquants_pages WHERE job_id = scan.id AND symbols_indexed = 0
        );

CREATE VIEW market_jquants_symbol_observations AS
    SELECT price.code, price.revision, scan.id AS job_id, scan.session_date AS session,
        page.observed_at, max(page.observed_at, scan.completed_at) AS visible_at,
        master.instrument_json, page.artifact_key, price.item_offset AS bar_offset,
        json_object('jobId', scan.id, 'sessionDate', scan.session_date, 'phase', page.phase,
            'cursor', page.input_cursor, 'nextCursor', page.next_cursor, 'ordinal', page.ordinal,
            'rowCount', page.row_count, 'skipped', page.skipped_count, 'observedAt', page.observed_at,
            'key', page.artifact_key, 'hash', page.artifact_sha256) AS part_json
    FROM market_jquants_price_entries AS price
    JOIN market_jquants_completed_scans AS scan ON scan.id = price.job_id
    JOIN market_jquants_pages AS page ON page.job_id = price.job_id
        AND page.phase = price.phase AND page.ordinal = price.ordinal
    JOIN market_jquants_master_entries AS master ON master.job_id = price.job_id AND master.code = price.code
    WHERE master.instrument_json IS NOT NULL;

ALTER TABLE market_history_archives RENAME TO market_history_archives_manual;

CREATE TABLE market_history_archives (
    instrument_id TEXT NOT NULL,
    session TEXT NOT NULL,
    revision TEXT NOT NULL,
    artifact_key TEXT NOT NULL,
    bar_offset INTEGER NOT NULL CHECK (bar_offset >= 0),
    revision_count INTEGER NOT NULL CHECK (revision_count > bar_offset),
    PRIMARY KEY (instrument_id, session, revision)
) WITHOUT ROWID;

INSERT INTO market_history_archives SELECT * FROM market_history_archives_manual;

DROP TABLE market_history_archives_manual;
