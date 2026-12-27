WITH deployment AS (
  SELECT DISTINCT project_id, source_revision, date_trunc('hour', CAST($3 AS timestamptz), 'UTC') AS deployed_hour
  FROM glitchtip_audit.project_release_revisions
  WHERE project_id = CAST($1 AS bigint) AND source_revision = CAST($2 AS text)
), release_counts AS (
  SELECT d.project_id, d.source_revision, d.deployed_hour,
    COALESCE(SUM(h.event_count) FILTER (WHERE h.hour_start < d.deployed_hour), 0) AS before_events,
    COALESCE(SUM(h.event_count) FILTER (WHERE h.hour_start > d.deployed_hour), 0) AS after_events
  FROM deployment AS d
  LEFT JOIN glitchtip_audit.project_hourly_errors AS h
    ON h.project_id = d.project_id
    AND h.hour_start >= d.deployed_hour - INTERVAL '4 hours'
    AND h.hour_start < d.deployed_hour + INTERVAL '5 hours'
  WHERE d.deployed_hour + INTERVAL '5 hours' <= date_trunc('hour', CURRENT_TIMESTAMP, 'UTC')
    AND d.deployed_hour >= CURRENT_TIMESTAMP - INTERVAL '30 days'
  GROUP BY d.project_id, d.source_revision, d.deployed_hour
)
SELECT project_id, source_revision, deployed_hour, before_events, after_events, after_events - before_events AS event_delta
FROM release_counts
