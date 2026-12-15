-- Keep ETF captures in the existing durable US universe while distinguishing them
-- from common stocks. `venue` remains the legacy NYSE/Nasdaq compatibility bucket.
ALTER TABLE insights_us_universe_symbols
	ADD COLUMN asset TEXT NOT NULL DEFAULT 'stock' CHECK (asset IN ('stock', 'etf'));

ALTER TABLE insights_us_universe_symbols
	ADD COLUMN etf_venue TEXT;

CREATE INDEX IF NOT EXISTS insights_us_universe_etf_latest
	ON insights_us_universe_symbols (security_id, session_date DESC)
	WHERE asset='etf' AND status='complete' AND has_data=1;
