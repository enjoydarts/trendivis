ALTER TABLE private_research_reviews ADD COLUMN availability_version INTEGER
  CHECK (availability_version IS NULL OR availability_version = 1);

ALTER TABLE private_research_reviews ADD COLUMN output_hash TEXT
  CHECK (
    (availability_version IS NULL) = (output_hash IS NULL)
    AND (output_hash IS NULL OR (length(output_hash) = 64 AND output_hash NOT GLOB '*[^a-f0-9]*'))
  );

ALTER TABLE private_research_reviews ADD COLUMN available_at TEXT
  CHECK (
    available_at IS NULL OR (
      availability_version IS 1
      AND available_at >= created_at
      AND strftime('%Y-%m-%dT%H:%M:%fZ', available_at) IS available_at
    )
  );

CREATE TRIGGER private_research_review_immutable BEFORE UPDATE OF
  run_key, instrument_id, market, session_date, strategy_version, input_hash, research_day,
  created_at, model_id, prompt_version, policy_status, input_json, output_en_json, output_ja_json,
  token_count, cost_microusd, availability_version, output_hash ON private_research_reviews
WHEN OLD.availability_version IS 1 OR NEW.availability_version IS 1
BEGIN SELECT RAISE(ABORT, 'private_research_review_immutable'); END;

CREATE TRIGGER private_research_availability_immutable BEFORE UPDATE OF available_at ON private_research_reviews
WHEN OLD.availability_version IS 1 AND OLD.available_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'private_research_availability_immutable'); END;
