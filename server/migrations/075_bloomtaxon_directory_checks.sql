-- Local reads of first-party directories. These never create Sage runs or feed entries.
CREATE TABLE bloomtaxon_directory_checks (
  source_id TEXT PRIMARY KEY NOT NULL,
  attempted_at INTEGER NOT NULL,
  success_at INTEGER,
  changed_at INTEGER,
  review_since INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  head_url TEXT,
  scanned INTEGER NOT NULL DEFAULT 0,
  entries TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(entries))
);
