-- Preserve all existing dated master snapshots while storing new snapshots as
-- compact references to a content-addressed instrument dictionary.
DROP VIEW IF EXISTS market_jquants_symbol_observations;
DROP VIEW IF EXISTS market_jquants_completed_scans;

ALTER TABLE market_jquants_master_entries RENAME TO market_jquants_master_entries_legacy;

CREATE TABLE market_jquants_instrument_catalog (
	instrument_hash TEXT PRIMARY KEY CHECK (length(instrument_hash) = 64),
	instrument_json TEXT NOT NULL CHECK (json_type(instrument_json) = 'object')
) WITHOUT ROWID;

CREATE TABLE market_jquants_master_entry_refs (
	job_id TEXT NOT NULL,
	phase TEXT NOT NULL CHECK (phase = 'master'),
	ordinal INTEGER NOT NULL,
	code TEXT NOT NULL CHECK (code GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][0-9]'),
	instrument_hash TEXT,
	PRIMARY KEY (job_id, code),
	FOREIGN KEY (job_id, phase, ordinal) REFERENCES market_jquants_pages (job_id, phase, ordinal) ON DELETE CASCADE,
	FOREIGN KEY (instrument_hash) REFERENCES market_jquants_instrument_catalog (instrument_hash)
) WITHOUT ROWID;

CREATE INDEX market_jquants_master_entry_refs_code ON market_jquants_master_entry_refs (code, job_id);

-- This compatibility view keeps historical readers on the same contract.
CREATE VIEW market_jquants_master_entries AS
	SELECT job_id, phase, ordinal, code, instrument_json FROM market_jquants_master_entries_legacy
	UNION ALL
	SELECT refs.job_id, refs.phase, refs.ordinal, refs.code, catalog.instrument_json
	FROM market_jquants_master_entry_refs AS refs
	LEFT JOIN market_jquants_instrument_catalog AS catalog
		ON catalog.instrument_hash = refs.instrument_hash;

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
