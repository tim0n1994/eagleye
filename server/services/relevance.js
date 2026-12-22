'use strict';

// The legacy profile API describes explicit saves and subscriptions. The
// feed reader also learns from deliberate interactions, separately per user.
const { getDB } = require('../db/connection');
const { getAll: getWatchlist } = require('./watchlist');
const { todayDigestDate } = require('./date-contract');

// Cache the explicit profile for /api/profile only. Keyed by
// user: a single shared entry would have leaked one account's interest profile
// into another account's For-You ranking.
const _profileCache = new Map(); // userId -> { profile, at }
const PROFILE_TTL_MS = 5 * 60 * 1000;

/**
 * Derive the user interest profile from explicit behaviour.
 * Returns { types: {slug: weight}, entities: Set<slug>, sources: {sourceId: weight},
 *           has_signal: boolean }.
 *
 *   - Watchlist entity subs → explicit entity affinities (high precision).
 *   - Watchlist type subs   → explicit type affinities.
 *   - Saved items           → implicit: their signal_types and their linked
 *                             entities feed the same affinity maps, weighted by
 *                             recency (recent saves count more).
 * Affinity weights are normalised to [0,1] via softmax-ish cap so a single
 * heavy type cannot dominate the profile display.
 */
function deriveProfile(userId) {
  const db = getDB();
  if (!db) return { types: {}, entities: new Set(), sources: {}, has_signal: false };

  const types = {};   // slug → raw affinity score
  const entities = new Set();
  const sources = {};

  // 1. Explicit watchlist subscriptions.
  const { subs } = getWatchlist(userId);
  for (const s of subs) {
    if (s.kind === 'entity' && s.value) {
      entities.add(s.value);
    } else if (s.kind === 'type' && s.value) {
      types[s.value] = (types[s.value] || 0) + 1.0; // explicit type sub = strong
    }
  }

  // 2. Implicit signal from saved items (recency-weighted).
  // A save is a stronger relevance signal than a watchlist type-sub (it's an
  // act on a specific item), so weight it higher, but decay older saves.
  const saves = db.prepare(`
    SELECT sv.item_id, sv.created_at, ss.signal_type, i.source_id
    FROM saved_items sv
    JOIN information_items i ON i.id = sv.item_id
    LEFT JOIN signal_scores ss ON ss.item_id = sv.item_id
    WHERE sv.user_id = ?
    ORDER BY sv.created_at DESC
    LIMIT 200
  `).all(userId);

  const now = Date.now();
  for (const sv of saves) {
    // Half-life ~30d: a save 30 days ago counts half as much as today's.
    const ageDays = (now - new Date(sv.created_at || now).getTime()) / 86400000;
    const w = 1.5 * Math.pow(0.5, Math.max(0, ageDays) / 30);
    if (sv.signal_type) types[sv.signal_type] = (types[sv.signal_type] || 0) + w;
    if (sv.source_id) sources[sv.source_id] = (sources[sv.source_id] || 0) + w;

    // Pull entities linked to this saved item into the affinity set.
    try {
      const ents = db.prepare(`
        SELECT DISTINCT ce.canonical_slug
        FROM entity_mentions em
        JOIN entity_links el ON el.mention_id = em.id
        JOIN canonical_entities ce ON ce.id = el.entity_id
        WHERE em.item_id = ?
      `).all(sv.item_id);
      for (const e of ents) if (e.canonical_slug) entities.add(e.canonical_slug);
    } catch { /* entity tables absent → skip */ }
  }

  // Normalise type affinities to [0,1] (cap at a soft max so no single type
  // overwhelms). maxObserved → 1.0; everything scales proportionally.
  const maxType = Math.max(1, ...Object.values(types));
  const typesNorm = {};
  for (const [k, v] of Object.entries(types)) typesNorm[k] = Math.min(1, v / maxType);

  const maxSrc = Math.max(1, ...Object.values(sources));
  const sourcesNorm = {};
  for (const [k, v] of Object.entries(sources)) sourcesNorm[k] = Math.min(1, v / maxSrc);

  return {
    types: typesNorm,
    entities,
    sources: sourcesNorm,
    has_signal: entities.size > 0 || Object.keys(typesNorm).length > 0 || Object.keys(sourcesNorm).length > 0,
  };
}

function getCachedProfile(userId) {
  const now = Date.now();
  const hit = _profileCache.get(userId);
  if (hit && (now - hit.at) < PROFILE_TTL_MS) return hit.profile;
  const profile = deriveProfile(userId);
  _profileCache.set(userId, { profile, at: now });
  return profile;
}

/** Invalidate one user's cached profile (call when their saves/watchlist change). */
function invalidateProfile(userId) {
  if (userId === undefined) _profileCache.clear();
  else _profileCache.delete(userId);
}

/**
 * Mark an item as seen (idempotent). Called when the user opens a card/detail.
 */
function markSeen(itemId, userId) {
  const db = getDB();
  if (!db || !itemId) return false;
  db.prepare(`INSERT OR IGNORE INTO seen_items (user_id, item_id) VALUES (?, ?)`)
    .run(userId, itemId);
  return true;
}

/**
 * Mark multiple items as seen at once (batch "mark all as read").
 * @param {string[]} itemIds
 * @returns {number} count marked
 */
function markManySeen(itemIds, userId) {
  const db = getDB();
  if (!db || !Array.isArray(itemIds) || itemIds.length === 0) return 0;
  const stmt = db.prepare(`INSERT OR IGNORE INTO seen_items (user_id, item_id) VALUES (?, ?)`);
  const tx = db.transaction(() => {
    for (const id of itemIds) stmt.run(userId, id);
  });
  tx();
  return itemIds.length;
}

// Missing scores can mean either a pending summary or delayed classification.
// Stay in the requested window, keep read history, and never invent an Alpha.
function recentUnranked(db, userId, since, today, limit, hidden) {
  const { readBlocklist, isBlocked } = require('./x-following-config');
  const blocked = readBlocklist();
  const rows = db.prepare(`
    SELECT i.id, i.title, i.title_zh, i.canonical_url, i.published_at, i.digest_date, i.author,
           s.label AS source_label, s.label_zh AS source_label_zh, s.slug AS source_slug,
           seen.item_id IS NOT NULL AS seen, sv.item_id IS NOT NULL AS saved
    FROM information_items i INDEXED BY idx_items_digest_date
    JOIN sources s ON s.id = i.source_id
    LEFT JOIN seen_items seen ON seen.user_id = ? AND seen.item_id = i.id
    LEFT JOIN saved_items sv ON sv.user_id = ? AND sv.item_id = i.id
    WHERE i.digest_date BETWEEN ? AND ? AND i.duplicate_of IS NULL
      AND (i.canonical_url LIKE 'https://%' OR i.canonical_url LIKE 'http://%')
    ORDER BY seen ASC, i.fetched_at DESC, i.id
  `);
  const items = [];
  for (const { author, ...item } of rows.iterate(userId, userId, since, today)) {
    if (hidden.has(item.id)) continue;
    if (item.source_slug === 'x-following' && isBlocked(author, blocked)) continue;
    items.push({ ...item, seen: !!item.seen, alpha_score: null, signal_type: null,
      relevance: null, personal_boost: null });
    if (items.length >= limit) break;
  }
  return items;
}

// One bounded job per distinct request. GET is read-only, including the
// monitor's periodic probe. No worker or connection remains between visits.
const pending = new Map();

function runReader(options) {
  const { Worker } = require('node:worker_threads');
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve('./for-you-reader'), { workerData: options });
    const guard = setTimeout(() => {
      worker.terminate();
      reject(new Error('Feed reader timed out'));
    }, 9500);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(guard);
      reject(new Error('Feed reader exited without returning a result'));
    });
  });
}

async function getForYou({ sinceDays = 3, limit = 60, userId } = {}) {
  const db = getDB();
  if (!db || !userId) throw new Error('Feed unavailable');
  const key = JSON.stringify([userId, sinceDays, limit]);
  if (pending.has(key)) return pending.get(key);
  const start = new Date();
  const today = todayDigestDate(start);
  start.setDate(start.getDate() - sinceDays);
  const since = todayDigestDate(start);
  const { readFeedback } = require('./for-you-feedback');
  const feedback = readFeedback(userId);
  const { subs } = getWatchlist(userId);
  const request = (async () => {
    try {
      if (pending.size >= 3) throw new Error('Feed reader at capacity');
      return await runReader({ dbPath: db.name, userId, since, today, limit, subs, feedback });
    } catch (error) {
      console.warn('[for-you] recent articles only:', error.message);
      const items = recentUnranked(db, userId, since, today, limit, new Set(feedback.dismissed));
      return { items, total: items.length, ranking_mode: items.length ? 'recent' : 'empty',
        metrics: feedback.metrics, degraded: true };
    }
  })();
  pending.set(key, request);
  try { return await request; } finally { pending.delete(key); }
}

module.exports = { deriveProfile, getCachedProfile, invalidateProfile, markSeen, markManySeen, getForYou };
