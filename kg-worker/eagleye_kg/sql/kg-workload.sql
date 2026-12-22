-- One row per active source, including sources with zero eligible items.
-- These are missing products. The worker can also refresh stale content.
-- Evaluate the indexed existence probes once even when defects overlap.
-- Walk product indexes in item ID order to avoid random page reads for
-- each source on a cold database. Only IDs and slugs enter the sort.
WITH eligible AS MATERIALIZED (
  SELECT s.slug, i.id FROM sources s
  LEFT JOIN information_items i ON i.source_id = s.id AND i.duplicate_of IS NULL
  WHERE s.is_active = 1 ORDER BY i.id
), flags AS MATERIALIZED (
  SELECT i.slug, i.id IS NOT NULL AS present,
    NOT EXISTS (SELECT 1 FROM item_features f WHERE f.item_id = i.id) AS feature,
    NOT (
      (:backend IN ('hash', 'auto') AND EXISTS (
        SELECT 1 FROM item_vectors v WHERE v.item_id = i.id
          AND v.vector_type = 'semantic-hash' AND v.model_name = 'eagleye-hash-v1'
      )) OR
      (:backend IN ('fastembed', 'auto') AND EXISTS (
        SELECT 1 FROM item_vectors v WHERE v.item_id = i.id
          AND v.vector_type = 'semantic-fastembed' AND v.model_name = 'BAAI/bge-small-en-v1.5'
      ))
    ) AS embedding,
    NOT EXISTS (
      SELECT 1 FROM item_vectors v WHERE v.item_id = i.id
        AND v.vector_type = 'semantic-lite' AND v.model_name = 'eagleye-hash-v1'
    ) AS lite,
    -- A terminal assessment is a dynamic assignment, even with no stable topic.
    NOT EXISTS (
      SELECT 1 FROM item_topic_assignments a WHERE a.item_id = i.id AND a.topic_kind = 'dynamic'
    ) AS dynamic
  FROM eligible i
)
SELECT slug, SUM(present) AS eligible,
       COUNT(*) FILTER (WHERE present AND feature) AS missing_features,
       COUNT(*) FILTER (WHERE present AND embedding) AS missing_embeddings,
       COUNT(*) FILTER (WHERE present AND lite) AS missing_topic_vectors,
       COUNT(*) FILTER (WHERE present AND dynamic) AS missing_dynamic_assignments,
       COUNT(*) FILTER (WHERE present AND (lite OR dynamic)) AS missing_topics,
       COUNT(*) FILTER (WHERE present AND (feature OR embedding OR lite OR dynamic)) AS pending,
       COUNT(*) FILTER (WHERE present AND NOT (feature OR embedding OR lite OR dynamic)) AS ready
FROM flags GROUP BY slug ORDER BY slug;
