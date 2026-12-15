CREATE TABLE openrouter_credentials (
	id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
	format_version INTEGER NOT NULL CHECK (format_version = 1),
	nonce BLOB NOT NULL CHECK (length(nonce) = 12),
	ciphertext BLOB NOT NULL CHECK (length(ciphertext) > 16)
) STRICT;
