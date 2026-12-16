CREATE INDEX IF NOT EXISTS insights_us_universe_queued_claim
    ON insights_us_universe_symbols (session_date, attempts, symbol, retry_after)
    WHERE status = 'queued';
