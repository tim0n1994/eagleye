-- Private workspace: intentionally not part of information_items, FTS,
-- public feeds, recommendation jobs, or read-only MCP projections.
CREATE TABLE private_radar_radar (
  event_key TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('alert','digest')),
  day TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX private_radar_radar_timeline ON private_radar_radar(day DESC, received_at DESC, event_key);
