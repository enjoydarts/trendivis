CREATE TABLE renewal_observations (
 id TEXT PRIMARY KEY NOT NULL,
 owner_key TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('private','demo')),
 instrument_id TEXT NOT NULL,
 market TEXT NOT NULL CHECK(market IN ('JP','US')),
 source_event_id TEXT,
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
 anchor_type TEXT NOT NULL CHECK(anchor_type IN ('event','current')),
 anchor_session TEXT NOT NULL,
 snapshot_id TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 question_id TEXT NOT NULL,
 question_text TEXT NOT NULL,
 horizons_json TEXT NOT NULL CHECK(json_type(horizons_json)='array'),
 note TEXT,
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','complete','archived')),
 version INTEGER NOT NULL DEFAULT 1,
 client_request_id TEXT NOT NULL,
 UNIQUE(owner_key,mode,client_request_id)
) STRICT;
CREATE INDEX renewal_observations_owner ON renewal_observations(owner_key,mode,status,created_at DESC);
CREATE TABLE renewal_observation_results (
 id TEXT PRIMARY KEY NOT NULL,
 observation_id TEXT NOT NULL REFERENCES renewal_observations(id),
 horizon INTEGER NOT NULL CHECK(horizon IN (1,5,20)),
 due_session TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'scheduled' CHECK(state IN ('scheduled','ready','unavailable')),
 answer TEXT,
 valid_days INTEGER NOT NULL DEFAULT 0,
 matching_days INTEGER,
 return_pct REAL,
 benchmark_pct REAL,
 reason TEXT,
 proof_json TEXT CHECK(proof_json IS NULL OR json_valid(proof_json)),
 reviewed_at INTEGER,
 version INTEGER NOT NULL DEFAULT 1,
 UNIQUE(observation_id,horizon)
) STRICT;
CREATE INDEX renewal_results_due ON renewal_observation_results(state,due_session);

CREATE TABLE renewal_observation_result_history (
    result_id TEXT NOT NULL REFERENCES renewal_observation_results(id),
    version INTEGER NOT NULL,
    archived_at INTEGER NOT NULL,
    record_json TEXT NOT NULL CHECK(json_valid(record_json)),
    PRIMARY KEY(result_id, version)
) STRICT, WITHOUT ROWID;
