const { createHash, randomUUID } = require('node:crypto');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FOCUS = new Set(['beijing', 'funding', 'pilot', 'research', 'competitor', 'learning', 'policy', 'school']);
const LEASE = 5 * MINUTE;

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function mode(env = process.env) {
  const value = env.EAGLEYE_BLOOMTAXON_RESEARCH_MODE;
  return ['shadow', 'publish', 'external'].includes(value) ? value : 'off';
}

function localResearch(env = process.env) {
  return ['shadow', 'publish'].includes(mode(env));
}

function parseIntent(input, { trigger = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const allowed = trigger ? ['topic', 'scope', 'focus'] : ['topic', 'scope', 'focus', 'hours', 'days'];
  if (Object.keys(input).some(key => !allowed.includes(key))) return null;
  const clean = s => typeof s === 'string' && !/\p{Cc}/u.test(s)
    ? s.normalize('NFKC').replace(/\s+/g, ' ').trim() : '';
  const topic = clean(input.topic);
  const scope = clean(input.scope ?? '');
  const focus = input.focus ?? 'beijing';
  const hours = input.hours ?? 6;
  const days = input.days ?? 14;
  if (topic.length < 4 || topic.length > 180 || scope.length > 320
    || (input.scope && !scope) || !FOCUS.has(focus) || ![3, 6, 24].includes(hours)
    || ![7, 14, 30].includes(days)) return null;
  const intentKey = hash(JSON.stringify([topic.toLowerCase(), scope.toLowerCase(), focus]));
  return { topic, scope, focus, hours, days, intentKey };
}

function submit(db, intent, { key, now = Date.now() } = {}) {
  return db.transaction(() => {
    if (key) {
      db.prepare('DELETE FROM bloomtaxon_trigger_receipts WHERE created_at < ?').run(now - 30 * DAY);
      const replay = db.prepare('SELECT intent_key FROM bloomtaxon_trigger_receipts WHERE key=?').get(key);
      if (replay) return { status: replay.intent_key === intent.intentKey ? 202 : 409 };
      if (db.prepare('SELECT count(*) n FROM bloomtaxon_trigger_receipts WHERE created_at > ?').get(now - HOUR).n >= 6) {
        return { status: 429 };
      }
    }

    const original = db.prepare('SELECT id,paused,ends_at FROM bloomtaxon_topics WHERE intent_key=?').get(intent.intentKey);
    if (!original || original.ends_at <= now) {
      const active = db.prepare("SELECT count(*) n FROM bloomtaxon_topics WHERE ends_at > ? AND id NOT LIKE 'bloomtaxon-auto-%'").get(now).n;
      if (active >= 12) return { status: 429 };
    }
    const id = original?.id || randomUUID();
    if (!original) {
      db.prepare('INSERT INTO bloomtaxon_topics (id,intent_key,topic,scope,focus,cadence,created_at,ends_at,due_at) '
        + 'VALUES (?,?,?,?,?,?,?,?,?)').run(id, intent.intentKey, intent.topic, intent.scope, intent.focus,
        intent.hours * HOUR, now, now + intent.days * DAY, now);
    } else if (!key && original.ends_at <= now) {
      db.prepare('UPDATE bloomtaxon_topics SET ends_at=?, cadence=?, due_at=?, paused=0, lease_token=NULL, lease_until=0 WHERE id=?')
        .run(now + intent.days * DAY, intent.hours * HOUR, now, id);
    } else if (key && original.ends_at <= now && !original.paused) {
      db.prepare('UPDATE bloomtaxon_topics SET ends_at=?, cadence=?, due_at=?, lease_token=NULL, lease_until=0 WHERE id=?')
        .run(now + intent.days * DAY, intent.hours * HOUR, now, id);
    }
    if (key) db.prepare('INSERT INTO bloomtaxon_trigger_receipts VALUES (?,?,?)').run(key, intent.intentKey, now);
    return { status: 202, id };
  }).immediate();
}

function claim(db, now) {
  return db.prepare('UPDATE bloomtaxon_topics SET lease_token=?, lease_until=? WHERE id=('
    + 'SELECT id FROM bloomtaxon_topics WHERE paused=0 AND ends_at>? AND due_at<=? AND lease_until<=? '
    + 'ORDER BY due_at,id LIMIT 1) AND NOT EXISTS (SELECT 1 FROM bloomtaxon_topics WHERE lease_until>?) RETURNING *')
    .get(randomUUID(), now + LEASE, now, now, now, now);
}

function setPaused(db, id, paused, now) {
  return db.prepare('UPDATE bloomtaxon_topics SET paused=?, lease_until=0, lease_token=NULL, '
    + 'due_at=CASE WHEN ?=0 THEN ? ELSE due_at END WHERE id=? AND ends_at > ?')
    .run(Number(paused), Number(paused), now, id, now).changes;
}

function list(db, now, runMode) {
  const topics = db.prepare('SELECT id,topic,scope,focus,cadence,created_at,ends_at,due_at,paused,'
    + 'lease_until>? AS running,last_run_at,last_result FROM bloomtaxon_topics ORDER BY created_at DESC LIMIT 80').all(now)
    .map(row => ({ ...row, last_result: row.last_result ? JSON.parse(row.last_result) : null }));
  const findings = runMode === 'shadow' ? db.prepare("SELECT record FROM bloomtaxon_research_events WHERE mode=? AND json_extract(record,'$.opportunity') IS NULL "
    + 'ORDER BY found_at DESC LIMIT 4').all(runMode).map(row => JSON.parse(row.record)) : [];
  const editions = runMode === 'shadow' ? db.prepare('SELECT day,entry_count,pdf IS NOT NULL AS has_pdf '
    + 'FROM bloomtaxon_research_editions WHERE mode=? ORDER BY day DESC LIMIT 7').all(runMode) : [];
  return { mode: runMode, topics, findings, editions };
}

module.exports = { hash, mode, localResearch, parseIntent, submit, claim, setPaused, list, MINUTE, HOUR, DAY };
