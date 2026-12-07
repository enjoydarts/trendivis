CREATE TABLE private_watchlist_walk_forward_plans (
  id TEXT PRIMARY KEY CHECK (length(id) = 64 AND id NOT GLOB '*[^a-f0-9]*'),
  parent_id TEXT NOT NULL REFERENCES private_watchlist_cohorts (id) ON DELETE CASCADE,
  policy_version TEXT NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 100),
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64 AND source_hash NOT GLOB '*[^a-f0-9]*'),
  calendar_hash TEXT NOT NULL CHECK (length(calendar_hash) = 64 AND calendar_hash NOT GLOB '*[^a-f0-9]*'),
  plan_key TEXT NOT NULL,
  report_key TEXT,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  UNIQUE (parent_id, policy_version, source_hash)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER private_watchlist_walk_forward_immutable
BEFORE UPDATE ON private_watchlist_walk_forward_plans
WHEN NEW.id IS NOT OLD.id
  OR NEW.parent_id IS NOT OLD.parent_id
  OR NEW.policy_version IS NOT OLD.policy_version
  OR NEW.source_hash IS NOT OLD.source_hash
  OR NEW.calendar_hash IS NOT OLD.calendar_hash
  OR NEW.plan_key IS NOT OLD.plan_key
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.report_key IS NOT NULL AND NEW.report_key IS NOT OLD.report_key)
BEGIN
  SELECT RAISE(ABORT, 'walk-forward plan or report is immutable');
END;
