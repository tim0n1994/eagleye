'use strict';

const { resourceKey } = require('./cross-source-evidence');

const WEIGHTS = { core: 10, signal: 5, adjacent: 3, explore: 2 };
const LANES = Object.keys(WEIGHTS);
const unit = value => Math.max(0, Math.min(1, Number(value) || 0));
const source = row => row.source_id || row.source_slug || '';
const date = row => String(row.published_at || row.fetched_at || row.digest_date || '');
const secondary = row => Boolean(row.negative || row.signal_type === 'non_tech');

function laneFor(row, hasSignal) {
  const affinity = hasSignal && !row.negative ? unit(row.affinity) : 0;
  if (hasSignal && !row.negative && (row.direct || affinity >= 0.65)) return 'core';
  if (!secondary(row) && (unit(row.alpha_score) >= 0.65 ||
      (unit(row.alpha_score) >= 0.5 && (unit(row.cross_source_score) >= 0.3 ||
        unit(row.velocity_score) >= 0.6 || unit(row.actionability_score) >= 0.8)))) return 'signal';
  if (affinity > 0) return 'adjacent';
  return 'explore';
}

function priority(row, lane) {
  const quality = unit(row.alpha_score);
  const personal = Number.isFinite(row.relevance) ? row.relevance : quality;
  const base = lane === 'core' || lane === 'adjacent' ? personal : quality;
  const update = row.is_new && row.related_event ? 0.15 : 0;
  // A classification hint is not evidence of a disagreement. Give a small
  // bump only to updates on stories the reader already engaged with.
  const dispute = update && row.signal_type === 'contradiction' ? 0.02 : 0;
  return base + update + dispute + 0.15 * Number(Boolean(row.is_new)) - 0.25 * Number(Boolean(row.seen))
    + 0.07 * unit(row.novelty_score) + 0.05 * unit(row.actionability_score)
    + 0.04 * unit(row.cross_source_score) + 0.04 * unit(row.velocity_score);
}

function aliases(row) {
  const keys = [];
  const url = resourceKey(row.canonical_url);
  if (url) keys.push('url:' + url);
  const title = String(row.title || row.title_zh || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const day = date(row).slice(0, 10);
  if (title.length >= 32 && /^\d{4}-\d{2}-\d{2}$/.test(day)) keys.push('title:' + day + ':' + title);
  return keys;
}

function groupRows(rows) {
  const byAlias = new Map();
  const groups = new Map();
  const unique = new Map();
  for (const row of rows) {
    if (row && row.id && !unique.has(row.id)) unique.set(row.id, row);
  }
  // Register authoritative IDs first. A reused URL must never merge two
  // indexed events; null marks a conflicting alias.
  function associate(alias, event) {
    byAlias.set(alias, byAlias.has(alias) && byAlias.get(alias) !== event ? null : event);
  }
  for (const row of unique.values()) {
    if (row.event_id) for (const alias of aliases(row)) associate(alias, 'event:' + row.event_id);
  }
  for (const row of unique.values()) {
    const keys = aliases(row);
    const known = new Set(keys.map(k => byAlias.get(k)).filter(Boolean));
    const event = row.event_id ? 'event:' + row.event_id :
      known.size === 1 ? [...known][0] : 'item:' + row.id;
    if (!groups.has(event)) groups.set(event, []);
    groups.get(event).push(row);
    if (!row.event_id && known.size <= 1) for (const alias of keys) associate(alias, event);
  }
  return groups.values();
}

function compare(a, b) {
  return Number(secondary(a.row)) - Number(secondary(b.row)) || b.score - a.score ||
    date(b.row).localeCompare(date(a.row)) || String(a.row.id).localeCompare(String(b.row.id));
}

function eventCard(members, hasSignal) {
  const ranked = members.map(row => {
    const lane = laneFor(row, hasSignal);
    return { row, lane, score: priority(row, lane) };
  }).sort(compare);
  const main = ranked[0];
  const sources = new Set([source(main.row)]);
  const distinct = [];
  const other = [];
  for (let i = 1; i < ranked.length; i++) {
    const row = ranked[i].row;
    const key = source(row);
    const queue = key && !sources.has(key) ? distinct : other;
    if (queue.length < 6) {
      const { id, title, title_zh, canonical_url, source_label, source_label_zh } = row;
      queue.push({ id, title, title_zh, canonical_url, source_label, source_label_zh });
    }
    sources.add(key);
  }
  sources.delete('');
  // Additional reporting is useful for comparison, without asserting that
  // outlets reached the same conclusion or are independent.
  const coverage = Math.min(0.03, 0.015 * Math.max(0, sources.size - 1));
  return { ...main, score: main.score + coverage, row: { ...main.row, lane: main.lane, evidence_count: ranked.length,
    is_new: members.some(row => row.is_new), related_event: members.some(row => row.related_event),
    source_count: sources.size, evidence: [...distinct, ...other].slice(0, 6) } };
}

function rankFeed(rows, { limit = 60, hasSignal = false } = {}) {
  const capacity = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 60;
  if (!capacity || !Array.isArray(rows)) return [];
  const queues = [new Map(), new Map()];
  for (const members of groupRows(rows)) {
    const card = eventCard(members, hasSignal);
    const queue = queues[Number(secondary(card.row))];
    if (!queue.has(card.lane)) queue.set(card.lane, []);
    queue.get(card.lane).push(card);
  }

  const out = [];
  const frontSources = new Map();
  const emitted = Object.fromEntries(LANES.map(lane => [lane, 0]));
  // Keep low-quality and negative feedback candidates for last-resort fill.
  for (const queue of queues) {
    const cursor = Object.fromEntries(LANES.map(lane => [lane, 0]));
    for (const items of queue.values()) items.sort(compare);
    while (out.length < capacity) {
      let choices = LANES.filter(lane => cursor[lane] < (queue.get(lane)?.length || 0));
      if (!choices.length) break;
      const selectedIndex = {};
      if (out.length < 10) {
        for (const lane of choices) {
          const cards = queue.get(lane);
          let i = cursor[lane];
          while (i < cards.length && (frontSources.get(source(cards[i].row)) || 0) >= 3) i++;
          if (i < cards.length) selectedIndex[lane] = i;
        }
        if (Object.keys(selectedIndex).length) choices = choices.filter(lane => selectedIndex[lane] !== undefined);
      }
      // Weighted fair scheduling redistributes empty lanes immediately.
      choices.sort((a, b) => (emitted[a] + 0.5) / WEIGHTS[a] - (emitted[b] + 0.5) / WEIGHTS[b]);
      const lane = choices[0];
      const cards = queue.get(lane);
      const start = cursor[lane];
      const i = selectedIndex[lane] ?? start;
      const card = cards[i];
      // During the first ten picks, preserve the order of deferred same-source cards.
      if (i !== start) cards.copyWithin(start + 1, start, i);
      cursor[lane]++;
      if (out.length < 10) {
        const key = source(card.row);
        frontSources.set(key, (frontSources.get(key) || 0) + 1);
      }
      out.push(card.row);
      emitted[lane]++;
    }
  }
  return out;
}

module.exports = { rankFeed };
