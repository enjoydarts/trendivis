CREATE TABLE historical_jp_replay_frames (
  id TEXT PRIMARY KEY CHECK (length(id) = 64 AND id NOT GLOB '*[^a-f0-9]*'),
  session_date TEXT NOT NULL,
  cutoff_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  witnessed_at TEXT NOT NULL,
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64 AND source_hash NOT GLOB '*[^a-f0-9]*'),
  plan_key TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX historical_jp_replay_frames_created ON historical_jp_replay_frames (created_at DESC, id DESC);

CREATE TABLE historical_jp_replay_parts (
  frame_id TEXT NOT NULL REFERENCES historical_jp_replay_frames (id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 5),
  code TEXT NOT NULL CHECK ((position = 0 AND code = 'TOPIX') OR
    (position > 0 AND code GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][0-9]')),
  instrument_json TEXT CHECK (instrument_json IS NULL OR json_type(instrument_json) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('queued', 'ready', 'excluded')),
  reason TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  artifact_key TEXT,
  PRIMARY KEY (frame_id, position),
  UNIQUE (frame_id, code),
  CHECK ((status = 'ready') = (artifact_key IS NOT NULL)),
  CHECK ((status = 'excluded') = (reason IS NOT NULL)),
  CHECK (lease_token IS NULL OR status = 'queued'),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
) STRICT, WITHOUT ROWID;

CREATE TABLE historical_jp_replay_history_slices (
  frame_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  start_index INTEGER NOT NULL CHECK (start_index BETWEEN 0 AND 300),
  bar_count INTEGER NOT NULL CHECK (bar_count > 0 AND start_index + bar_count <= 301),
  artifact_key TEXT NOT NULL,
  PRIMARY KEY (frame_id, position, start_index),
  FOREIGN KEY (frame_id, position) REFERENCES historical_jp_replay_parts(frame_id, position) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
