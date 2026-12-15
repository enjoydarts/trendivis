CREATE INDEX IF NOT EXISTS insights_us_universe_security_history
	ON insights_us_universe_symbols (security_id, session_date DESC)
	WHERE status = 'complete';
