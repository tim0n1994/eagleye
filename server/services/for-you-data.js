'use strict';

const BATCH_SIZE = 400;

// Start every lookup from the requested IDs. In particular, walking the
// whole entity graph before filtering mentions makes longer feed windows slow.
function annotate(db, rows) {
  const byId = new Map();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, { topics: [], entities: [], topicSlugs: new Set() });
    const data = byId.get(row.id);
    row.topics = data.topics;
    row.entities = data.entities;
  }
  if (!rows.length) return;

  const taxonomy = db.prepare(`
    SELECT a.item_id, t.slug, t.name, t.name_zh, t.parent_topic_id
    FROM json_each(?) ids
    CROSS JOIN item_topic_assignments a ON a.item_id=ids.value AND a.topic_kind='taxonomy'
    CROSS JOIN topic_taxonomy t ON t.id=a.topic_id AND t.status='active'
    GROUP BY a.item_id, t.id ORDER BY a.item_id, MAX(a.relevance) DESC, t.slug
  `);
  const legacy = db.prepare(`
    SELECT a.item_id, t.slug, t.name, t.name_zh, t.parent_topic_id
    FROM json_each(?) ids CROSS JOIN item_topics a ON a.item_id=ids.value
    CROSS JOIN topics t ON t.id=a.topic_id AND t.status='active'
    ORDER BY a.item_id, a.relevance DESC, t.slug
  `);
  const entities = db.prepare(`
    SELECT DISTINCT m.item_id, e.canonical_slug AS slug, e.canonical_name AS name
    FROM json_each(?) ids CROSS JOIN entity_mentions m ON m.item_id=ids.value
    CROSS JOIN entity_links l ON l.mention_id=m.id
    CROSS JOIN canonical_entities e ON e.id=l.entity_id
    ORDER BY m.item_id, slug
  `);
  const ids = [...byId.keys()];
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = JSON.stringify(ids.slice(offset, offset + BATCH_SIZE));
    for (const query of [taxonomy, legacy]) {
      for (const { item_id, ...topic } of query.iterate(batch)) {
        const data = byId.get(item_id);
        if (data.topicSlugs.has(topic.slug)) continue;
        data.topicSlugs.add(topic.slug);
        data.topics.push(topic);
      }
    }
    for (const { item_id, ...entity } of entities.iterate(batch)) byId.get(item_id).entities.push(entity);
  }
}

function excerpt(value, limit) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= limit ? text : text.slice(0, limit - 1).trimEnd() + '…';
}

function keyPoints(raw) {
  if (!raw) return [];
  try {
    const points = JSON.parse(raw);
    return Array.isArray(points)
      ? points.filter(point => typeof point === 'string' && point.trim()).slice(0, 5).map(point => excerpt(point, 180))
      : [];
  } catch { return []; }
}

function addSummaries(db, items) {
  if (!items.length) return;
  const recent = db.prepare(`
    SELECT ids.value AS item_id, s.one_liner, s.short_summary, s.why_it_matters, s.key_points,
           s.one_liner_zh, s.short_summary_zh, s.why_it_matters_zh, s.key_points_zh
    FROM json_each(?) ids LEFT JOIN ai_summaries s ON s.rowid=(
      SELECT a.rowid FROM ai_summaries a WHERE a.item_id=ids.value
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
    )
  `);
  const summaries = new Map(recent.all(JSON.stringify(items.map(item => item.id))).map(row => [row.item_id, row]));
  for (const item of items) {
    const row = summaries.get(item.id);
    for (const lang of ['', '_zh']) {
      item['one_liner' + lang] = excerpt(row?.['one_liner' + lang], 240);
      item['short_summary' + lang] = excerpt(row?.['short_summary' + lang], 640);
      item['why_it_matters' + lang] = excerpt(row?.['why_it_matters' + lang], 360);
      item['key_points' + lang] = keyPoints(row?.['key_points' + lang]);
    }
  }
}

module.exports = { annotate, addSummaries };
