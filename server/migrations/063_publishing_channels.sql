PRAGMA foreign_keys = OFF;

CREATE TABLE publishing_accounts_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('wechat','x','xiaohongshu','linkedin','bilibili')),
  external_id TEXT NOT NULL,
  label TEXT NOT NULL,
  credentials TEXT NOT NULL DEFAULT '',
  connected INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, platform, external_id)
);

INSERT INTO publishing_accounts_next (id,user_id,platform,external_id,label,credentials,connected,updated_at)
SELECT id,user_id,platform,external_id,label,credentials,connected,updated_at FROM publishing_accounts;

DROP TABLE publishing_accounts;
ALTER TABLE publishing_accounts_next RENAME TO publishing_accounts;

ALTER TABLE publishing_drafts ADD COLUMN style_preset TEXT;
