CREATE TABLE private_radar_topics (
  id TEXT PRIMARY KEY,
  intent_key TEXT NOT NULL UNIQUE,
  topic TEXT NOT NULL,
  scope TEXT NOT NULL,
  focus TEXT NOT NULL,
  cadence INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  lease_until INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  last_run_at INTEGER,
  last_result TEXT
);
CREATE INDEX private_radar_topics_due ON private_radar_topics(paused,due_at,lease_until);

CREATE TABLE private_radar_trigger_receipts (
  key TEXT PRIMARY KEY,
  intent_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX private_radar_trigger_time ON private_radar_trigger_receipts(created_at);

CREATE TABLE private_radar_research_checks (
  topic_id TEXT NOT NULL REFERENCES private_radar_topics(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  state TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  discovery TEXT NOT NULL,
  PRIMARY KEY(topic_id,url)
);
CREATE INDEX private_radar_checks_due ON private_radar_research_checks(topic_id,checked_at);

CREATE TABLE private_radar_research_events (
  event_key TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES private_radar_topics(id),
  url TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  found_at INTEGER NOT NULL,
  record TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('shadow','publish'))
);
CREATE INDEX private_radar_events_url ON private_radar_research_events(url,found_at DESC);
CREATE INDEX private_radar_events_subject ON private_radar_research_events(subject_key,found_at DESC);
CREATE INDEX private_radar_events_time ON private_radar_research_events(mode,found_at DESC);

CREATE TABLE private_radar_research_editions (
  day TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK(mode IN ('shadow','publish')),
  pdf BLOB CHECK(pdf IS NULL OR (typeof(pdf) = 'blob' AND length(pdf) BETWEEN 1 AND 8388608)),
  entry_count INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);
