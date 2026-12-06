CREATE TABLE passkey_owner (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_handle TEXT NOT NULL UNIQUE
);

CREATE TABLE passkey_credentials (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL DEFAULT 1 REFERENCES passkey_owner(id),
    label TEXT NOT NULL,
    public_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
    transports TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);

CREATE TABLE passkey_sessions (
    token_hash TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL REFERENCES passkey_credentials(id) ON DELETE CASCADE,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX passkey_sessions_expiry ON passkey_sessions(expires_at);
CREATE INDEX passkey_sessions_credential ON passkey_sessions(credential_id);

CREATE TABLE passkey_flows (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('setup', 'login', 'add')),
    challenge TEXT NOT NULL,
    user_handle TEXT,
    session_hash TEXT REFERENCES passkey_sessions(token_hash) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    CHECK ((kind = 'setup') = (user_handle IS NOT NULL)),
    CHECK ((kind = 'add') = (session_hash IS NOT NULL))
);

CREATE INDEX passkey_flows_expiry ON passkey_flows(expires_at);
