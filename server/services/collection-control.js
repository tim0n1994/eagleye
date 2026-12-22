'use strict';

// Shared process-wide admission control for scheduled and manual collections.
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const gates = new Map();
function boundedEnv(key, fallback, max) {
  const n = Number(process.env[key]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}
async function gated(key, capacity, signal, work, spacing = 0) {
  let gate = gates.get(key);
  if (!gate) gates.set(key, gate = { active: 0, waiters: [], next: 0 });
  signal?.throwIfAborted();
  if (gate.active >= capacity) {
    await new Promise((resolve, reject) => {
      const waiter = { resolve: () => { signal?.removeEventListener('abort', abort); resolve(); } };
      const abort = () => {
        const i = gate.waiters.indexOf(waiter);
        if (i >= 0) gate.waiters.splice(i, 1);
        reject(signal.reason);
      };
      gate.waiters.push(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  } else gate.active++;
  try {
    signal?.throwIfAborted();
    const wait = Math.max(0, gate.next - Date.now());
    gate.next = Date.now() + wait + spacing;
    if (wait) await delay(wait, undefined, { signal });
    signal?.throwIfAborted();
    return await work();
  } finally {
    const next = gate.waiters.shift();
    if (next) next.resolve();
    else gate.active--;
  }
}
function withSourceSlot(slug, signal, work) {
  return gated(`source:${slug}`, 1, signal, () =>
    gated('sources', boundedEnv('COLLECTION_CONCURRENCY', 4, 16), signal, work));
}
// Upstreams that throttle by request rate. arXiv's API terms ask for one
// request per three seconds on a single connection; the four arXiv sources
// shared the default slot and drew 429s (11-26, 12-02, 12-17, 12-21).
// COLLECTION_HOST_* env still wins.
const HOST_POLICIES = {
  'export.arxiv.org': { concurrency: 1, spacingMs: 3000 },
};
function withHostSlot(url, signal, work) {
  let host;
  try { host = new URL(url).hostname; } catch { return work(); }
  const policy = HOST_POLICIES[host] || {};
  return gated(`host:${host}`, boundedEnv('COLLECTION_HOST_CONCURRENCY', policy.concurrency ?? 2, 8), signal,
    work, boundedEnv('COLLECTION_HOST_SPACING_MS', policy.spacingMs ?? 500, 10000));
}
function intervalHours(source) {
  if (Number(source.expected_interval_hours) > 0) return Number(source.expected_interval_hours);
  if (source.slug === 'x-following' && process.env.X_FOLLOWING_MODE !== 'per-user') return 2;
  if (source.slug === 'startup-archive') return 168;
  if (/arxiv|neuroscience-nature|neuroscience-elife/.test(source.slug)) return 24;
  if (source.slug === 'xiaohongshu') return 24;
  if (/lerobot|isaaclab|oatutor|deeptutor|mne|pynwb|brainflow/.test(source.slug)) return 12;
  return 6;
}
// Failure backoff: 5m, then 15m, 30m, 1h ... 16h, capped by the source interval.
// The old 30m-first doubling left a transient upstream timeout unattended for
// half an hour (2026-12-22 06:04 physical-ai-arxiv; a manual retry at 06:26
// answered in 1.1s).
const RECOVERY_BACKOFF_MINUTES = [5, 15, 30, 60, 120, 240, 480, 960];
function recoveryHours(interval, failures) {
  const minutes = RECOVERY_BACKOFF_MINUTES[Math.min(Math.max(failures, 1) - 1, RECOVERY_BACKOFF_MINUTES.length - 1)];
  return Math.min(interval, minutes / 60);
}
// Fixed per-slug offset (0-19m) on 12h+ cadences so sources sharing a host and
// an interval do not all come due in the same collector round.
function staggerMs(slug, hours) {
  if (hours < 12) return 0;
  const digest = crypto.createHash('sha1').update(slug).digest('hex');
  return (parseInt(digest.slice(0, 2), 16) % 20) * 60000;
}
function recordCollection(slug, data) {
  const { getDB, writeTransaction } = require('../db/connection');
  const db = getDB();
  if (!db) return;
  return writeTransaction(db, 'collection.state', () => updateCollectionState(db, slug, data));
}
function updateCollectionState(db, slug, data) {
  const source = db.prepare('SELECT * FROM sources WHERE slug = ?').get(slug);
  if (!source) return;
  const previous = db.prepare('SELECT * FROM source_collection_state WHERE slug = ?').get(slug);
  const cancelled = data.cancelled === true;
  const incomplete = Boolean(data.error || data.failed > 0);
  const failures = incomplete ? (previous?.failures || 0) + 1 : 0;
  let hours = incomplete ? recoveryHours(intervalHours(source), failures) : data.partial ? 1 / 12 : intervalHours(source);
  const endpointRetry = Date.parse(data.next_retry_at || '');
  if (!data.error && data.failed > 0 && Number.isFinite(endpointRetry)) {
    hours = Math.max(0.5, Math.min(intervalHours(source), (endpointRetry - Date.now()) / 3600000));
  }
  const now = new Date().toISOString();
  const stagger = incomplete ? 0 : staggerMs(slug, hours);
  const outcome = cancelled ? 'cancelled' : data.error ? 'failed' : data.partial ? 'partial' : data.notModified ? 'not_modified' : data.inserted > 0 ? 'stored' : data.fetched > 0 ? 'unchanged' : 'empty';
  db.prepare(`INSERT INTO source_collection_state
    (slug, last_attempt_at, last_request_success_at, last_parse_success_at, last_commit_at, next_due_at,
     outcome, fetched, inserted, duplicates, skipped, failures, error_class)
    VALUES (@slug,@now,@request,@parsed,@committed,@due,@outcome,@fetched,@inserted,@duplicates,@skipped,@failures,@error)
    ON CONFLICT(slug) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      last_request_success_at=COALESCE(excluded.last_request_success_at,last_request_success_at),
      last_parse_success_at=COALESCE(excluded.last_parse_success_at,last_parse_success_at),
      last_commit_at=COALESCE(excluded.last_commit_at,last_commit_at), next_due_at=excluded.next_due_at,
      outcome=excluded.outcome,fetched=excluded.fetched,inserted=excluded.inserted,
      duplicates=excluded.duplicates,skipped=excluded.skipped,failures=excluded.failures,error_class=excluded.error_class`)
    .run({ slug, now, request: data.requestSucceeded ? now : null,
      parsed: data.parsed ? now : null, committed: cancelled || data.error || data.partial ? null : now,
      due: cancelled ? (previous?.next_due_at || now) : new Date(Date.now() + hours * 3600000 + stagger).toISOString(), outcome,
      fetched: data.fetched || 0, inserted: data.inserted || 0, duplicates: data.duplicates || 0,
      skipped: data.skipped || 0, failures: cancelled ? (previous?.failures || 0) : failures,
      error: cancelled ? (previous?.error_class || null) : (data.error || (data.failed > 0 ? 'partial' : null)) });
  if (cancelled) return;
  if (!data.error && data.failed > 0) {
    db.prepare("UPDATE sources SET last_error_class = 'partial', health_status = 'stale' WHERE slug = ?").run(slug);
  } else if (!data.error && data.requestSucceeded && data.parsed) {
    db.prepare("UPDATE sources SET last_error_class = NULL, health_status = 'healthy' WHERE slug = ? AND last_error_class = 'partial'").run(slug);
  }
}
function lookbackHours(slug) {
  const db = require('../db/connection').getDB();
  const row = db?.prepare('SELECT last_commit_at FROM source_collection_state WHERE slug = ?').get(slug);
  const last = Date.parse(row?.last_commit_at || '');
  // Bound catch-up to 30 days; a feed/API cannot recover data its publisher removed.
  return Number.isFinite(last) ? Math.min(720, Math.max(36, (Date.now() - last) / 3600000 + 24)) : 168;
}
module.exports = { lookbackHours, withSourceSlot, withHostSlot, intervalHours, recordCollection };
