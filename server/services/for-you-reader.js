'use strict';

const { workerData, parentPort } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { annotate, addSummaries } = require('./for-you-data');
const { rankFeed } = require('./for-you-ranking');
const { searchMatch } = require('./for-you-feedback');
const { readBlocklist, isBlocked } = require('./x-following-config');

const day = 86400000;
const utc = value => Date.parse(String(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'));
const key = (kind, value) => kind + ':' + value;

// An item can be opened, saved, annotated and then used in a draft. Count
// only its strongest signal. Never infer interest from batch seen_items.
function history(db, userId, feedback, now) {
  const weights = new Map();
  function credit(id, at, weight, reason) {
    if (typeof id !== 'string') return;
    const age = Math.max(0, now - (utc(at) || now));
    const score = weight * Math.pow(0.5, age / (30 * day));
    if (score > (weights.get(id)?.score || 0.05)) weights.set(id, { score, reason });
  }
  for (const row of feedback.opens) credit(row.id, row.at, row.count > 1 ? 0.8 : 0.18, 'read');
  for (const row of feedback.research) credit(row.id, row.at, 1.6, 'research');
  const saves = db.prepare('SELECT item_id, created_at FROM saved_items WHERE user_id=? ORDER BY created_at DESC LIMIT 200');
  for (const row of saves.all(userId)) credit(row.item_id, row.created_at, 1.8, 'saved');
  const notes = db.prepare(`SELECT item_id, updated_at FROM publishing_notes
    WHERE user_id=? AND (trim(note) <> '' OR trim(excerpt) <> '') ORDER BY updated_at DESC LIMIT 200`);
  for (const row of notes.all(userId)) credit(row.item_id, row.updated_at, 2, 'note');
  const drafts = db.prepare(`SELECT json_extract(src.value,'$.id') AS item_id, d.updated_at
    FROM (SELECT updated_at, sources_json FROM publishing_drafts WHERE user_id=?
      AND json_valid(sources_json) ORDER BY updated_at DESC LIMIT 40) d
    CROSS JOIN json_each(d.sources_json) src WHERE src.type='object' LIMIT 400`);
  for (const row of drafts.all(userId)) credit(row.item_id, row.updated_at, 2.4, 'draft');
  for (const id of feedback.dismissed) weights.set(id, { score: -2, reason: 'dismiss' });
  return weights;
}

function candidates(db, { userId, since, today }) {
  const blocked = readBlocklist();
  const rows = db.prepare(`
    SELECT i.id, i.title, i.title_zh, i.canonical_url, i.published_at, i.digest_date,
           i.author, i.source_id, i.fetched_at, x.event_id,
           s.label AS source_label, s.label_zh AS source_label_zh, s.slug AS source_slug,
           ss.alpha_score, ss.signal_type, ss.novelty_score, ss.velocity_score,
           ss.cross_source_score, ss.actionability_score,
           seen.item_id IS NOT NULL AS seen, sv.item_id IS NOT NULL AS saved
    FROM information_items i INDEXED BY idx_items_digest_date
    JOIN sources s ON s.id = i.source_id
    LEFT JOIN intelligence_items x ON x.item_id = i.id
    LEFT JOIN signal_scores ss ON ss.item_id = i.id
    LEFT JOIN seen_items seen ON seen.user_id = ? AND seen.item_id = i.id
    LEFT JOIN saved_items sv ON sv.user_id = ? AND sv.item_id = i.id
    WHERE i.digest_date BETWEEN ? AND ? AND i.duplicate_of IS NULL
      AND (i.canonical_url LIKE 'https://%' OR i.canonical_url LIKE 'http://%')
  `).all(userId, userId, since, today);
  return rows.filter(r => r.source_slug !== 'x-following' || !isBlocked(r.author, blocked));
}

function features(row) {
  const list = [];
  function add(kind, value, name, zh) {
    if (value) list.push({ kind, value, name, name_zh: zh || null });
  }
  for (const e of row.entities) add('entity', e.slug, e.name);
  for (const t of row.topics) add('topic', t.slug, t.name, t.name_zh);
  if (!['uncategorized', 'non_tech'].includes(row.signal_type)) add('type', row.signal_type, row.signal_type);
  add('source', row.source_id, row.source_label, row.source_label_zh);
  return list;
}

function learn(db, rows, weights, subs) {
  const all = new Map(rows.map(r => [r.id, r]));
  const missing = [...weights.keys()].filter(id => !all.has(id));
  for (let i = 0; i < missing.length; i += 400) {
    const ids = missing.slice(i, i + 400);
    const old = db.prepare(`SELECT i.id,i.source_id,ss.signal_type,x.event_id
      FROM information_items i LEFT JOIN signal_scores ss ON ss.item_id=i.id
      LEFT JOIN intelligence_items x ON x.item_id=i.id WHERE i.id IN (${ids.map(() => '?')})`).all(...ids);
    for (const r of old) all.set(r.id, r);
  }
  annotate(db, [...all.values()]);
  const interests = new Map();
  const hiddenEvents = new Set();
  const knownEvents = new Map();
  for (const [id, { score, reason }] of weights) {
    const row = all.get(id);
    if (!row) continue;
    if (row.event_id && score < 0) hiddenEvents.add(row.event_id);
    if (row.event_id && score > 0) knownEvents.set(row.event_id, id);
    for (const f of features(row)) {
      const k = key(f.kind, f.value);
      const item = interests.get(k) || { feature: f, score: 0, strongest: 0, dislikes: 0 };
      if (score > item.strongest) Object.assign(item, { reason, strongest: score });
      if (score < 0) item.dislikes++;
      item.score += score;
      interests.set(k, item);
    }
  }
  const followed = new Set(subs.map(s => key(s.kind, s.value)));
  return { interests, followed, hiddenEvents, knownEvents };
}

// Broad source/type matches are weak hints. A single click must not turn an
// entire topic into a core interest, even if the account has no other history.
function match(row, profile, feedback, now) {
  const traits = features(row);
  let best = null;
  let direct = false;
  let penalty = 0;
  let affinity = 0;
  const strengths = { entity: 0.9, topic: 0.78, type: 0.32, source: 0.12 };
  const options = [];
  for (const f of traits) {
    const k = key(f.kind, f.value);
    const follow = profile.followed.has(k);
    const h = profile.interests.get(k);
    const strength = strengths[f.kind];
    if (f.kind !== 'source' && f.value.length <= 160) options.push({ ...f, following: follow });
    if (follow) direct = true;
    if (!follow && h?.dislikes) penalty = Math.max(penalty, strength * Math.min(1, h.dislikes * 0.55));
    const value = follow ? 1 : strength * Math.min(1, Math.max(0, h?.score || 0) / 1.5);
    if (value > (best?.weight || 0)) best = { ...f, reason: follow ? 'follow' : h.reason, weight: value };
    // A familiar source alone must leave room for new directions.
    if (f.kind !== 'source') affinity = Math.max(affinity, value);
  }
  const search = searchMatch(feedback, (row.title || '') + ' ' + (row.title_zh || ''));
  if (search >= 0.5 && !direct) {
    affinity = Math.max(affinity, 0.72 + search * 0.22);
    best = { reason: 'search' };
  }
  const fetched = utc(row.fetched_at);
  const age = Math.max(0, now - (fetched || 0));
  const isNew = feedback.last_visit && fetched > utc(feedback.last_visit);
  const boost = Math.max(affinity, best?.weight || 0) * 0.34 - penalty * 0.5;
  row.seen = Boolean(row.seen);
  row.saved = Boolean(row.saved);
  row.direct = direct;
  row.affinity = affinity;
  row.is_new = Boolean(isNew);
  row.negative = penalty >= 0.35 && !direct;
  row.relevance = (row.alpha_score || 0) + boost + 0.10 * Math.pow(0.5, age / (2 * day));
  row.personal_boost = Math.round(boost * 1000) / 1000;
  row.reason = best;
  row.signal_hint = row.velocity_score >= 0.6 ? 'velocity' : row.actionability_score >= 0.8 ? 'action' : 'alpha';
  row.follows = ['topic', 'entity', 'type'].flatMap(kind =>
    options.filter(o => o.kind === kind).sort((a, b) => Number(b.following) - Number(a.following)).slice(0, 1));
  row.related_event = Boolean(row.event_id && profile.knownEvents.has(row.event_id) && profile.knownEvents.get(row.event_id) !== row.id);
}

function present(row) {
  const { id, title, title_zh, canonical_url, published_at, digest_date, source_slug, source_label, source_label_zh,
    alpha_score, signal_type, relevance, personal_boost, seen, saved, lane, evidence_count, source_count,
    evidence, reason, signal_hint, is_new, follows, related_event } = row;
  return { id, title, title_zh, canonical_url, published_at, digest_date, source_slug, source_label, source_label_zh,
    alpha_score, signal_type, relevance: Math.round(relevance * 1000) / 1000, personal_boost, seen, saved, lane,
    evidence_count, source_count, evidence, reason, signal_hint, is_new, related_event, follows };
}

function read(db, options) {
  const { userId, limit, subs, feedback } = options;
  const now = Date.now();
  const rows = candidates(db, options);
  const weights = history(db, userId, feedback, now);
  const profile = learn(db, rows, weights, subs);
  const positives = new Set([...profile.followed, ...[...profile.interests].filter(([, h]) => h.score > 0).map(([k]) => k)]);
  const count = kind => [...positives].filter(k => k.startsWith(kind + ':')).length;
  const hasSignal = positives.size > 0 || feedback.searches.some(s => s.count >= 2);
  const top = [...profile.interests.values()].filter(h => h.score > 0 && h.feature.kind !== 'source')
    .sort((a, b) => b.score - a.score).slice(0, 8).map(h => h.feature);
  const hidden = new Set(feedback.dismissed);
  const available = rows.filter(r => !hidden.has(r.id) && !profile.hiddenEvents.has(r.event_id));
  const scored = available.filter(r => Number.isFinite(r.alpha_score));
  let items;
  if (scored.length) {
    for (const row of scored) match(row, profile, feedback, now);
    items = rankFeed(scored, { limit, hasSignal }).map(present);
  } else {
    items = available.sort((a, b) => a.seen - b.seen || String(b.fetched_at).localeCompare(String(a.fetched_at)))
      .slice(0, limit).map(row => {
        match(row, profile, feedback, now);
        return { ...present(row), relevance: null, personal_boost: null, reason: null };
      });
  }
  addSummaries(db, items);
  return { items, total: items.length, ranking_mode: scored.length ? 'scored' : items.length ? 'recent' : 'empty',
    profile: { top, has_signal: hasSignal, type_count: count('type'), entity_count: count('entity'), topic_count: count('topic') },
    last_visit: feedback.last_visit, metrics: feedback.metrics, filtered: rows.length - available.length };
}

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
try { parentPort.postMessage(read(db, workerData)); } finally { db.close(); }
