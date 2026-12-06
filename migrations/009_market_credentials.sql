CREATE TABLE market_credentials (
    provider TEXT PRIMARY KEY NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
    format_version INTEGER NOT NULL CHECK (format_version > 0),
    nonce BLOB NOT NULL CHECK (typeof(nonce) = 'blob' AND length(nonce) = 12),
    ciphertext BLOB NOT NULL CHECK (typeof(ciphertext) = 'blob' AND length(ciphertext) > 16)
);
