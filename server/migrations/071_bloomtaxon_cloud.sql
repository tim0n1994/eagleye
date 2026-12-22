-- Private external observations stay out of the public index and local work queue.
CREATE TABLE bloomtaxon_cloud_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  finished_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','partial','failed')),
  report TEXT NOT NULL,
  handover INTEGER NOT NULL DEFAULT 0 CHECK(handover IN (0,1))
);
CREATE INDEX bloomtaxon_cloud_run_time ON bloomtaxon_cloud_runs(finished_at DESC);
CREATE INDEX bloomtaxon_cloud_handover ON bloomtaxon_cloud_runs(handover) WHERE handover=1;
CREATE INDEX bloomtaxon_feed_received ON bloomtaxon_radar(kind,received_at DESC);

CREATE TABLE bloomtaxon_cloud_findings (
  delivery_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  day TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY(delivery_key,event_id)
);
CREATE INDEX bloomtaxon_cloud_timeline ON bloomtaxon_cloud_findings(day DESC,observed_at DESC);
CREATE INDEX bloomtaxon_cloud_versions ON bloomtaxon_cloud_findings(event_id,observed_at DESC,received_at DESC);
