'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { VALID_SUMMARY_SQL, taskContext } = require('./llm-shared');
const { todayDigestDate } = require('./date-contract');
const { computeScoreRows } = require('./signals-score');

// Translation can create a complete summary without going through enrichItems.
// Cover all For-You windows, newest first, even when enrichment stays idle.
function recentCandidates(db, limit) {
  const { readBlocklist, isBlocked } = require('./x-following-config');
  const blocked = readBlocklist();
  const now = new Date();
  const today = todayDigestDate(now);
  now.setDate(now.getDate() - 14);
  const candidates = db.prepare(`
    SELECT i.id, i.title, i.author, i.created_at, i.published_at, i.digest_date, s.slug AS source_slug
    FROM information_items i INDEXED BY idx_items_digest_date
    JOIN sources s ON s.id = i.source_id
    WHERE i.digest_date BETWEEN ? AND ? AND i.duplicate_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM signal_scores WHERE item_id = i.id AND alpha_score IS NOT NULL)
      AND EXISTS (SELECT 1 FROM ai_summaries WHERE item_id = i.id AND ${VALID_SUMMARY_SQL})
    ORDER BY i.digest_date DESC
  `);
  const items = [];
  for (const item of candidates.iterate(todayDigestDate(now), today)) {
    // Skip before counting the batch so blocked accounts cannot starve it.
    if (item.source_slug === 'x-following' && isBlocked(item.author, blocked)) continue;
    items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

// Only the job owner may commit, after rechecking cancellation and the blocklist.
async function run() {
  const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  try {
    const items = recentCandidates(db, workerData.limit);
    return items.length ? await computeScoreRows(db, items, taskContext({ localBackfill: true })) : [];
  } finally {
    db.close();
  }
}

run().then(
  rows => parentPort.postMessage({ rows }),
  error => parentPort.postMessage({ error }),
);
