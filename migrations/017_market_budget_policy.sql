CREATE TABLE market_budget_policies (
    provider TEXT PRIMARY KEY NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
    daily_limit INTEGER NOT NULL CHECK (daily_limit BETWEEN 0 AND 9007199254740991),
    monthly_limit INTEGER NOT NULL CHECK (monthly_limit BETWEEN 0 AND 9007199254740991)
) STRICT;
