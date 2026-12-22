-- Cover the bounded seek pages, including the rowid high-water mark.
CREATE INDEX IF NOT EXISTS idx_items_digest_rank
  ON information_items(digest_date, score DESC, id ASC, source_id)
  WHERE duplicate_of IS NULL;
