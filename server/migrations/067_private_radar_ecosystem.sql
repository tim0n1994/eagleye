CREATE TABLE private_radar_ecosystem_runs (
  day TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  lease_token TEXT,
  lease_until INTEGER NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK(state IN ('running','ready','partial','unavailable')),
  report TEXT
);
