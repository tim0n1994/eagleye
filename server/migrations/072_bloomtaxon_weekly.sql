-- Private, append-only publication log. Never an alert, a morning edition or a Sage run.
CREATE TABLE bloomtaxon_weekly (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  week_end TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 99),
  sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  summary TEXT NOT NULL,
  report TEXT NOT NULL,
  findings TEXT NOT NULL CHECK(json_valid(findings)),
  UNIQUE(week_end, revision)
);
