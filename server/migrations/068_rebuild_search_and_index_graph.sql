-- The old contentless FTS table received rowid-only 'delete' commands.
-- Those commands cannot remove the original postings and can break BM25.
DROP TRIGGER IF EXISTS items_fts_ai;
DROP TRIGGER IF EXISTS items_fts_ad;
DROP TRIGGER IF EXISTS items_fts_au;
DROP TABLE IF EXISTS items_fts;

CREATE VIRTUAL TABLE items_fts USING fts5(
  title, title_zh, summary,
  tokenize='trigram'
);

CREATE VIEW search_item_content AS
  SELECT i.rowid AS item_rowid, i.id AS item_id, i.title, COALESCE(i.title_zh, '') AS title_zh,
         COALESCE(i.original_summary, '') || ' ' || COALESCE((
           SELECT group_concat(COALESCE(a.one_liner_zh, '') || ' ' || COALESCE(a.short_summary_zh, ''), ' ')
           FROM ai_summaries a
           WHERE a.item_id = i.id
         ), '') AS summary
  FROM information_items i;

INSERT INTO items_fts(rowid, title, title_zh, summary)
  SELECT item_rowid, title, title_zh, summary FROM search_item_content;

CREATE TRIGGER items_fts_ai AFTER INSERT ON information_items BEGIN
  DELETE FROM items_fts WHERE rowid = new.rowid;
  INSERT INTO items_fts(rowid, title, title_zh, summary)
    SELECT item_rowid, title, title_zh, summary FROM search_item_content WHERE item_rowid = new.rowid;
END;
CREATE TRIGGER items_fts_ad AFTER DELETE ON information_items BEGIN
  DELETE FROM items_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER items_fts_au AFTER UPDATE ON information_items
WHEN old.rowid IS NOT new.rowid OR old.id IS NOT new.id
  OR old.title IS NOT new.title OR old.title_zh IS NOT new.title_zh
  OR old.original_summary IS NOT new.original_summary
BEGIN
  DELETE FROM items_fts WHERE rowid = old.rowid;
  INSERT INTO items_fts(rowid, title, title_zh, summary)
    SELECT item_rowid, title, title_zh, summary FROM search_item_content WHERE item_rowid = new.rowid;
END;

CREATE TRIGGER items_fts_summary_ai AFTER INSERT ON ai_summaries BEGIN
  DELETE FROM items_fts WHERE rowid = (SELECT rowid FROM information_items WHERE id = new.item_id);
  INSERT INTO items_fts(rowid, title, title_zh, summary)
    SELECT item_rowid, title, title_zh, summary FROM search_item_content WHERE item_id = new.item_id;
END;
CREATE TRIGGER items_fts_summary_ad AFTER DELETE ON ai_summaries BEGIN
  DELETE FROM items_fts WHERE rowid = (SELECT rowid FROM information_items WHERE id = old.item_id);
  INSERT INTO items_fts(rowid, title, title_zh, summary)
    SELECT item_rowid, title, title_zh, summary FROM search_item_content WHERE item_id = old.item_id;
END;
CREATE TRIGGER items_fts_summary_au AFTER UPDATE OF item_id, one_liner_zh, short_summary_zh ON ai_summaries
WHEN old.item_id IS NOT new.item_id OR old.one_liner_zh IS NOT new.one_liner_zh
  OR old.short_summary_zh IS NOT new.short_summary_zh
BEGIN
  DELETE FROM items_fts WHERE rowid IN (SELECT rowid FROM information_items WHERE id IN (old.item_id, new.item_id));
  INSERT INTO items_fts(rowid, title, title_zh, summary)
    SELECT item_rowid, title, title_zh, summary FROM search_item_content WHERE item_id IN (old.item_id, new.item_id);
END;

CREATE INDEX IF NOT EXISTS idx_graph_edges_weight ON graph_edges(weight DESC);
