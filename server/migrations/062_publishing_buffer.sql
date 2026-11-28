CREATE TABLE publishing_buffer_grants (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  credentials TEXT NOT NULL
);
