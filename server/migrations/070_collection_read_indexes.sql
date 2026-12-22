-- Match the translation queue's item-id order and read only the fields
-- required to decide if a card still needs work.
CREATE INDEX IF NOT EXISTS idx_items_translation_coverage
  ON information_items(id, source_id, title_zh_status, title_zh);

-- Dashboard queries exclude duplicates and group by source. The previous
-- quality index did not include duplicate_of and required full row lookups.
CREATE INDEX IF NOT EXISTS idx_items_live_stats
  ON information_items(duplicate_of, source_id, digest_date, fetched_at, enrichment_attempts, id);
