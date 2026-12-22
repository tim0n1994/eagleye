'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { getDB } = require('../db/connection');
const { getValue, setValue } = require('../db/user-data');

const KEY = 'for_you_feedback_v1';
const DAY = 86400000;
const SESSION_MS = 30 * 60000;
const OUTCOMES = new Map([['open', 'opens'], ['save', 'saves'], ['create', 'creates'], ['research', 'research']]);
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id);

function load(userId, now) {
  if (!validId(userId)) throw new TypeError('Account required');
  const value = getValue(KEY, userId) || {};
  const cutoff = new Date(now - 30 * DAY).toISOString();
  const recent = (key, limit) => (value[key] || []).filter(row => row.at >= cutoff).slice(0, limit);
  return {
    dismissed: (value.dismissed || []).slice(0, 300),
    opens: recent('opens', 200),
    research: recent('research', 200),
    searches: recent('searches', 40),
    salt: value.salt || null,
    exposures: recent('exposures', 600),
    last_visit: value.last_visit || null,
    activity_at: value.activity_at || null,
  };
}

function withMetrics(state) {
  const cutoff = new Date(Date.now() - 30 * DAY).toISOString();
  const metrics = { exposures: state.exposures.length, per10: {} };
  for (const key of OUTCOMES.values()) {
    metrics[key] = state.exposures.filter(row => row[key] >= cutoff).length;
    metrics.per10[key] = metrics.exposures ? Math.round(metrics[key] * 100 / metrics.exposures) / 10 : 0;
  }
  metrics.discoveries = state.exposures.filter(row => row.discovered_at >= cutoff).length;
  const seconds = state.exposures.filter(row => row.first_interaction_at >= cutoff)
    .map(row => row.first_seconds).filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(seconds.length / 2);
  metrics.median_seconds = seconds.length
    ? Math.round((seconds[middle] + seconds[Math.floor((seconds.length - 1) / 2)]) / 2)
    : null;
  return { ...state, metrics };
}

function readFeedback(userId) {
  const now = Date.now();
  const state = load(userId, now);
  // Compute the baseline without moving it. The page confirms a successful visit.
  if (state.activity_at && now - Date.parse(state.activity_at) >= SESSION_MS) state.last_visit = state.activity_at;
  return withMetrics(state);
}

// Salt prevents matching a digest across accounts. Only hashes are persisted.
function tokens(text, limit) {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/(\p{Script=Han}+)/gu, ' $1 ');
  const words = normalized.match(/[\p{L}\p{N}]+/gu) || [];
  const result = new Set();
  for (const word of words) {
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length && result.size < limit; i++) result.add(chars[i - 1] + chars[i]);
    } else if (word.length >= 2) result.add(word);
    if (result.size >= limit) break;
  }
  return [...result];
}

function hash(salt, word) {
  return createHash('sha256').update(salt).update('\0').update(word).digest('hex').slice(0, 32);
}

function searchMatch(feedback, title) {
  const repeated = feedback?.searches?.filter(row => row.count >= 2);
  if (!repeated?.length || !feedback.salt || typeof title !== 'string') return 0;
  const hashes = new Set(tokens(title.slice(0, 512), 96).map(word => hash(feedback.salt, word)));
  let best = 0;
  for (const row of repeated) {
    const matches = row.terms.filter(term => hashes.has(term)).length;
    best = Math.max(best, matches / row.terms.length * Math.min(1, row.count / 4));
  }
  return best;
}

function storeSearch(state, query, at) {
  if (typeof query !== 'string' || query.length > 160) throw new TypeError('Invalid search');
  const words = tokens(query.trim(), 12);
  if (!words.length) return;
  state.salt ||= randomBytes(16).toString('hex');
  const terms = words.map(word => hash(state.salt, word)).sort();
  const key = hash(state.salt, terms.join(' '));
  const previous = state.searches.find(row => row.key === key);
  // Duplicate form submissions and immediate retries represent one search.
  if (previous && Date.parse(at) - Date.parse(previous.at) < 60000) return;
  state.searches = [{ key, terms, count: Math.min(20, (previous?.count || 0) + 1), at },
    ...state.searches.filter(row => row.key !== key)].slice(0, 40);
}

function applyEvent(state, event, at) {
  const { action, id } = event;
  if (action === 'visit') {
    if (state.activity_at && Date.parse(at) - Date.parse(state.activity_at) >= SESSION_MS) {
      state.last_visit = state.activity_at;
    }
    state.activity_at = at;
    return;
  }
  if (action === 'search') return storeSearch(state, event.query, at);
  if (action === 'impression') {
    if (!Array.isArray(event.ids) || event.ids.length > 60 || !event.ids.every(validId)) throw new TypeError('Invalid item IDs');
    const ids = new Set(event.ids);
    const exploreIds = event.exploreIds ?? [];
    if (!Array.isArray(exploreIds) || exploreIds.length > 60 || !exploreIds.every(item => ids.has(item))) {
      throw new TypeError('Invalid exploration IDs');
    }
    const explore = new Set(exploreIds);
    const existing = new Map(state.exposures.map(row => [row.id, row]));
    const refreshed = Array.from(ids, item => {
      const row = existing.get(item) || {};
      const start = row.shown_at || row.at;
      const exploring = explore.has(item);
      // A repeat impression in the same context must not restart the clock.
      const keepStart = start && exploring === Boolean(row.exploring) && Date.parse(at) - Date.parse(start) < SESSION_MS;
      return { ...row, id: item, at, exploring, shown_at: keepStart ? start : at };
    });
    state.exposures = [...refreshed, ...state.exposures.filter(row => !ids.has(row.id))].slice(0, 600);
    return;
  }
  if (!validId(id)) throw new TypeError('Invalid item ID');
  if (action === 'dismiss' || action === 'undo') {
    state.dismissed = state.dismissed.filter(item => item !== id);
    if (action === 'dismiss') state.dismissed = [id, ...state.dismissed].slice(0, 300);
    return;
  }
  const key = OUTCOMES.get(action);
  if (!key && action !== 'read') throw new TypeError('Invalid feedback action');
  if (action === 'open' || action === 'read') {
    const previous = state.opens.find(row => row.id === id);
    if (!previous || Date.parse(at) - Date.parse(previous.at) >= 60000) {
      state.opens = [{ id, count: Math.min(20, (previous?.count || 0) + 1), at },
        ...state.opens.filter(row => row.id !== id)].slice(0, 200);
    }
  }
  if (action === 'read') return;
  if (action === 'research') state.research = [{ id, at }, ...state.research.filter(row => row.id !== id)].slice(0, 200);
  const exposure = state.exposures.find(row => row.id === id);
  if (!exposure) return;
  exposure[key] = at;
  const elapsed = Date.parse(at) - Date.parse(exposure.shown_at || exposure.at);
  if (elapsed < 0 || elapsed > SESSION_MS) return;
  if (exposure.exploring) exposure.discovered_at = at;
  const cutoff = new Date(Date.parse(at) - 30 * DAY).toISOString();
  if (!exposure.first_interaction_at || exposure.first_interaction_at < cutoff) {
    exposure.first_interaction_at = at;
    exposure.first_seconds = Math.round(elapsed / 1000);
  }
}

function recordFeedback(userId, event) {
  if (!validId(userId) || !event || typeof event !== 'object') throw new TypeError('Invalid feedback');
  const db = getDB();
  if (!db) throw new Error('Feedback storage unavailable');
  return db.transaction(() => {
    const now = Date.now();
    const state = load(userId, now);
    applyEvent(state, event, new Date(now).toISOString());
    setValue(KEY, state, userId);
    return withMetrics(state);
  }).immediate();
}

module.exports = { readFeedback, recordFeedback, searchMatch };
