UPDATE analysis_runs
SET published_at = finished_at
WHERE status = 'complete'
  AND published_at IS NULL
  AND finished_at IS NOT NULL
  AND snapshot_key IS NOT NULL
  AND snapshot_sha256 IS NOT NULL;
