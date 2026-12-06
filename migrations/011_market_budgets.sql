CREATE TABLE market_budget_reservations (
    id TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
    utc_day TEXT NOT NULL,
    utc_month TEXT NOT NULL CHECK (utc_month = substr(utc_day, 1, 7)),
    reserved_calls INTEGER NOT NULL CHECK (reserved_calls > 0),
    actual_calls INTEGER CHECK (actual_calls >= 0 AND actual_calls <= reserved_calls)
) STRICT;

CREATE INDEX market_budget_by_period
    ON market_budget_reservations (provider, utc_month, utc_day);
