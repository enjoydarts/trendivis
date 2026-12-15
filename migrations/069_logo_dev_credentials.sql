CREATE TABLE logo_dev_credentials (
	id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
	state TEXT NOT NULL CHECK (state IN ('stored', 'cleared')),
	format_version INTEGER,
	nonce BLOB,
	ciphertext BLOB,
	CHECK (
		(state = 'stored' AND format_version > 0 AND typeof(nonce) = 'blob' AND length(nonce) = 12 AND typeof(ciphertext) = 'blob' AND length(ciphertext) > 16)
		OR (state = 'cleared' AND format_version IS NULL AND nonce IS NULL AND ciphertext IS NULL)
	)
);
