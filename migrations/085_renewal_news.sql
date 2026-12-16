CREATE TABLE renewal_news (
	owner_key TEXT NOT NULL,
	source_id TEXT NOT NULL,
	canonical_url_hash TEXT NOT NULL,
	market TEXT NOT NULL CHECK (market IN ('JP','US')),
	instrument_id TEXT NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	source TEXT NOT NULL,
	published_at TEXT NOT NULL,
	observed_at TEXT NOT NULL,
	imported_at TEXT NOT NULL,
	summary TEXT,
	PRIMARY KEY (owner_key, source_id, market, instrument_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX renewal_news_related ON renewal_news(owner_key,market,instrument_id,published_at DESC);
