-- Historical coverage includes duplicates, inactive sources, all models and
-- all assignment kinds. Each item contributes at most once to each column.
WITH items_by_id AS MATERIALIZED (
  SELECT id, source_id FROM information_items ORDER BY id
), flags AS MATERIALIZED (
  SELECT i.source_id,
    EXISTS (SELECT 1 FROM item_features f WHERE f.item_id = i.id) AS feature,
    EXISTS (SELECT 1 FROM item_tag_assignments t WHERE t.item_id = i.id) AS tagged,
    EXISTS (SELECT 1 FROM item_topic_assignments a WHERE a.item_id = i.id) AS topic,
    EXISTS (SELECT 1 FROM entity_mentions e WHERE e.item_id = i.id) AS entity,
    EXISTS (SELECT 1 FROM item_vectors v WHERE v.item_id = i.id) AS vector
  FROM items_by_id i WHERE i.id IS NOT NULL
), totals AS (
  SELECT source_id, COUNT(*) AS items, SUM(feature) AS with_features,
    SUM(tagged) AS with_tags, SUM(topic) AS with_topics, SUM(entity) AS with_entities,
    SUM(vector) AS with_vectors
  FROM flags GROUP BY source_id
)
SELECT s.slug, COALESCE(s.label_zh, s.label) AS label, COALESCE(t.items, 0) AS items,
       COALESCE(t.with_features, 0) AS with_features, COALESCE(t.with_tags, 0) AS with_tags,
       COALESCE(t.with_topics, 0) AS with_topics, COALESCE(t.with_entities, 0) AS with_entities,
       COALESCE(t.with_vectors, 0) AS with_vectors
FROM sources s LEFT JOIN totals t ON t.source_id = s.id
ORDER BY CASE s.slug
  WHEN 'x-following' THEN 0
  WHEN 'hacker-news' THEN 1
  WHEN 'github-trending' THEN 2
  WHEN 'hugging-face' THEN 3
  WHEN 'product-hunt' THEN 4
  ELSE 99
END, s.slug;
