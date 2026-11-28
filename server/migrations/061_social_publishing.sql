CREATE TABLE publishing_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('wechat','x','xiaohongshu')),
  external_id TEXT NOT NULL,
  label TEXT NOT NULL,
  credentials TEXT NOT NULL DEFAULT '',
  connected INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, platform, external_id)
);

CREATE TABLE publishing_oauth_states (
  state_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE publishing_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES publishing_accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  content TEXT NOT NULL,
  receipt TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  run_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, account_id, fingerprint)
);

CREATE INDEX publishing_deliveries_ready ON publishing_deliveries(status, run_at);
CREATE INDEX publishing_deliveries_user ON publishing_deliveries(user_id, created_at DESC);
CREATE INDEX publishing_deliveries_account ON publishing_deliveries(account_id, status);
