CREATE TABLE renewal_editions (
    snapshot_id TEXT PRIMARY KEY REFERENCES insights_snapshots(snapshot_id),
    market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
    session TEXT NOT NULL,
    cutoff TEXT NOT NULL,
    previous_session TEXT,
    input_hash TEXT NOT NULL,
    rules_version INTEGER NOT NULL DEFAULT 1,
    next_chunk INTEGER NOT NULL DEFAULT 0,
    chunk_count INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'complete')),
    updated_at INTEGER NOT NULL,
    published_at INTEGER,
    summary_json TEXT CHECK (summary_json IS NULL OR json_valid(summary_json)),
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX renewal_editions_by_market ON renewal_editions (market, status, session DESC, cutoff DESC);

CREATE TABLE renewal_coverage (
    snapshot_id TEXT NOT NULL REFERENCES renewal_editions(snapshot_id),
    instrument_id TEXT NOT NULL,
    change_pct REAL,
    previous_change_pct REAL,
    sector TEXT,
    sector_name TEXT,
    judged INTEGER NOT NULL CHECK (judged IN (0, 1)),
    PRIMARY KEY (snapshot_id, instrument_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE renewal_events (
    event_id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL REFERENCES renewal_editions(snapshot_id),
    instrument_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (json_valid(evidence)),
    material_hash TEXT NOT NULL,
    owner_key TEXT CHECK (owner_key IS NULL OR length(owner_key) > 0),
    save_generation INTEGER,
    CHECK ((owner_key IS NULL) = (save_generation IS NULL))
) STRICT;

CREATE UNIQUE INDEX renewal_public_event ON renewal_events (snapshot_id, instrument_id, rule_id) WHERE owner_key IS NULL;
CREATE UNIQUE INDEX renewal_personal_event ON renewal_events (snapshot_id, instrument_id, rule_id, owner_key, save_generation) WHERE owner_key IS NOT NULL;
CREATE INDEX renewal_events_by_material ON renewal_events (material_hash);
CREATE INDEX renewal_events_by_instrument ON renewal_events (instrument_id, snapshot_id);

CREATE TABLE renewal_receipts (
    owner_key TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('demo', 'private')),
    event_id TEXT NOT NULL,
    market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
    instrument_id TEXT NOT NULL,
    save_generation INTEGER NOT NULL,
    acknowledged_at INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    PRIMARY KEY (owner_key, mode, event_id, save_generation)
) STRICT, WITHOUT ROWID;

CREATE TABLE renewal_saved_boundaries (
    owner_key TEXT NOT NULL,
    market TEXT NOT NULL,
    instrument_id TEXT NOT NULL,
    save_generation INTEGER NOT NULL,
    session TEXT NOT NULL,
    PRIMARY KEY (owner_key, market, instrument_id, save_generation)
) STRICT, WITHOUT ROWID;

INSERT INTO renewal_saved_boundaries
SELECT w.owner_key,w.market,w.instrument_id,w.created_at,coalesce(seen.session,latest.session,original.session)
FROM insights_saved_company w
LEFT JOIN insights_snapshots seen ON seen.snapshot_id=w.seen_snapshot_id
LEFT JOIN insights_snapshots original ON original.snapshot_id=w.snapshot_id
LEFT JOIN insights_latest_snapshots p ON p.mode=w.mode AND p.market=w.market
LEFT JOIN insights_snapshots latest ON latest.snapshot_id=p.snapshot_id
WHERE w.mode='private' AND coalesce(seen.session,latest.session,original.session) IS NOT NULL;
