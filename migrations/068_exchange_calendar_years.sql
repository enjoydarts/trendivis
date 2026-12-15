CREATE TABLE exchange_calendar_years (
	market TEXT NOT NULL CHECK (market IN ('JP', 'US')),
	year INTEGER NOT NULL CHECK (year BETWEEN 2025 AND 9999),
	calendar_json TEXT CHECK (calendar_json IS NULL OR json_valid(calendar_json)),
	fetched_at INTEGER,
	attempted_at INTEGER NOT NULL,
	PRIMARY KEY (market, year),
	CHECK ((calendar_json IS NULL) = (fetched_at IS NULL))
) STRICT, WITHOUT ROWID;
