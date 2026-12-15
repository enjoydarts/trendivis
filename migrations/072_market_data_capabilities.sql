CREATE TABLE market_data_capabilities (
  dataset TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('jquants', 'eodhd')),
  endpoint TEXT NOT NULL,
  plan TEXT,
  entitlement TEXT NOT NULL CHECK (entitlement IN ('available', 'unavailable', 'unknown')),
  coverage TEXT,
  history TEXT,
  delay TEXT,
  rate_limit TEXT,
  external_llm_allowed TEXT NOT NULL DEFAULT 'unknown' CHECK (external_llm_allowed IN ('available', 'unavailable', 'unknown')),
  checked_at TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE market_data_llm_permissions (
  dataset TEXT NOT NULL REFERENCES market_data_capabilities(dataset),
  recipient TEXT NOT NULL CHECK (recipient IN ('openai', 'anthropic', 'openrouter')),
  upstream_provider TEXT NOT NULL DEFAULT '',
  verified_at TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK (length(trim(evidence)) > 0),
  PRIMARY KEY (dataset, recipient, upstream_provider),
  CHECK (recipient != 'openrouter' OR length(trim(upstream_provider)) > 0)
);
INSERT INTO market_data_capabilities
  (dataset, provider, endpoint, plan, entitlement, coverage, history, delay, checked_at, reason)
VALUES
  ('jp-equity','jquants','/equities/bars/daily',NULL,'unknown','東証普通株の保存実績あり','初期約1年の保存実績','契約依存','2026-12-14','保存データは確認済み。ローカル契約の詳細と外部送信許諾は未確認。'),
  ('us-equity','eodhd','/api/eod' || char(59) || ' /api/eod-bulk-last-day','Historical Data','unknown','NYSE / Nasdaq普通株の保存実績あり','初期約1年の保存実績','日足確定後','2026-12-14','保存実績と接続済みコネクタの応答あり。外部送信許諾は未確認。'),
  ('jp-index','jquants','/indices/bars/daily/topix',NULL,'unknown','TOPIX応答の確認実績',NULL,NULL,'2026-12-14','TOPIX以外は個別に確認が必要。'),
  ('us-index','eodhd','/api/eod/GSPC.INDX','Historical Data','unknown','S&P 500応答の確認実績',NULL,NULL,'2026-12-14','S&P 500以外は個別に確認が必要。'),
  ('fx','eodhd','/api/eod/USDJPY.FOREX','Historical Data','unknown','米ドル円応答の確認実績',NULL,NULL,'2026-12-14','日付と出典が確認できた保存値のみを使用する。'),
  ('us-intraday','eodhd','/api/intraday','Historical Data','unavailable',NULL,NULL,NULL,'2026-12-14','接続済みコネクタの過去分足照会は403。');
