const { getDB } = require('../db/connection');
const { hash, mode, claim, MINUTE, HOUR, DAY } = require('./private-radar-topics');
const { fetchDocuments, findCandidates } = require('./private-radar-research-sources');
const { verifyCandidate, identifier, signature, materiallyChanged } = require('./private-radar-evidence');
const { insertEntry } = require('./private-radar-feed-store');
const { reportDay, findingBody, completeEdition } = require('./private-radar-edition');
const ecosystem = require('./private-radar-ecosystem');

function recordChanges(db, topic, changes, result, now, runMode) {
  return db.transaction(() => {
    const lease = db.prepare('SELECT 1 FROM private_radar_topics WHERE id=? AND lease_token=? AND lease_until>? AND ends_at>?')
      .get(topic.id, topic.lease_token, now, now);
    if (!lease) return;
    for (const change of changes) {
      const url = change.result.url || change.candidate.url;
      const { record, state } = change.result;
      const { title, date, index } = change.candidate;
      const check = db.prepare('INSERT INTO private_radar_research_checks VALUES (?,?,?,?,?,?) '
        + 'ON CONFLICT(topic_id,url) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,discovery=excluded.discovery '
        + 'RETURNING first_seen').get(topic.id, change.candidate.url, state, now, now,
        JSON.stringify({ title, date, index, canonical: url }));
      if (!record) continue;
      const subject = hash(identifier(record.subject));
      const existing = db.prepare('SELECT record FROM private_radar_research_events WHERE url=? OR subject_key=? '
        + 'ORDER BY found_at DESC LIMIT 1').get(url, subject);
      const previous = existing && JSON.parse(existing.record);
      if (previous && !materiallyChanged(previous, record)) continue;
      // An older announcement may only yield an update if the official page supplies a fresh revision date.
      if (previous && record.official_date < reportDay(now - 7 * DAY)
        && (!record.revision_date || record.revision_date < reportDay(now - 7 * DAY))) continue;
      const key = 'alert:' + hash(subject + ':' + signature(record.claims));
      record.first_found = reportDay(check.first_seen);
      const inserted = db.prepare('INSERT INTO private_radar_research_events VALUES (?,?,?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING')
        .run(key, topic.id, url, subject, now, JSON.stringify(record), runMode);
      if (!inserted.changes) continue;
      if (runMode === 'publish') {
        insertEntry(db, { event_key: key, kind: 'alert', day: reportDay(now),
          title: record.title, body: findingBody(record), sources_json: JSON.stringify(record.sources) });
      }
      result.new_findings++;
    }
    const retry = result.state === 'unavailable' || result.state === 'partial' ? Math.min(topic.cadence, HOUR) : topic.cadence;
    db.prepare('UPDATE private_radar_topics SET last_run_at=?,last_result=?,due_at=?,lease_until=0,lease_token=NULL WHERE id=?')
      .run(now, JSON.stringify(result), Math.min(now + retry, topic.ends_at), topic.id);
    return result;
  }).immediate();
}

async function checkTopic(db, topic, env, clock, assess) {
  const runMode = mode(env);
  const today = reportDay(clock());
  const { get, count } = fetchDocuments();
  const priorChecks = db.prepare('SELECT * FROM private_radar_research_checks WHERE topic_id=? '
    + 'ORDER BY checked_at LIMIT 180').all(topic.id);
  const changes = [];
  let coverage;
  try {
    const found = await findCandidates(topic, priorChecks, env, get, today, clock() - Math.min(topic.cadence, HOUR) / 2);
    coverage = found.coverage;
    const checks = await Promise.all(found.candidates.map(async candidate => {
      const stored = db.prepare('SELECT record FROM private_radar_research_events WHERE url=? ORDER BY found_at DESC LIMIT 1')
        .get(candidate.canonical || candidate.url);
      const prior = stored ? JSON.parse(stored.record) : null;
      try {
        const result = await verifyCandidate(candidate, topic, today, get, prior, assess);
        return { candidate, result };
      } catch (error) {
        const state = error.message === 'missing_primary_evidence' ? 'unverified' : 'unreachable';
        return { candidate, result: { state } };
      }
    }));
    changes.push(...checks);
  } catch {
    coverage = [{ source: 'Configured sources', state: 'unavailable' }];
  }
  const failed = changes.filter(change => ['partial', 'unreachable', 'model_unavailable'].includes(change.result.state)).length;
  const unavailable = coverage.filter(source => source.state === 'unavailable').length;
  const state = !coverage.length || unavailable === coverage.length ? 'unavailable'
    : failed || unavailable ? 'partial' : 'checked';
  const result = { state, coverage, followups: changes.length, unverified: changes.filter(change => !change.result.record).length,
    model_unavailable: changes.some(change => change.result.state === 'model_unavailable'), requests: count(), new_findings: 0 };
  return recordChanges(db, topic, changes, result, clock(), runMode);
}

let timer;
let running = false;
let digestRetryAfter = 0;

async function runOnce({ db = getDB(), env = process.env, clock = Date.now, assess } = {}) {
  const runMode = mode(env);
  if (!db || runMode === 'off') return {};
  const topic = claim(db, clock());
  const result = topic ? await checkTopic(db, topic, env, clock, assess) : null;
  return { topic: result, edition: await completeEdition(db, clock(), runMode, env) };
}

async function tick() {
  if (!timer || running) return;
  running = true;
  try {
    const db = getDB();
    if (!db) return;
    const study = await ecosystem.runDaily(db);
    if (study) {
      console.info('[PrivateRadar] Ecosystem cycle', study.state, 'planner', study.planner,
        'searches', study.coverage.searches, 'sources', study.coverage.readable,
        'decision cards', study.findings, 'model', study.modelAvailable ? 'completed' : 'unavailable');
    }
    const topic = claim(db, Date.now());
    if (topic) {
      const result = await checkTopic(db, topic, process.env, Date.now);
      if (result) console.info('[PrivateRadar] Research completed', result.state, 'requests', result.requests, 'new', result.new_findings);
    }
    if (timer && Date.now() >= digestRetryAfter) {
      try {
        const edition = await completeEdition(db, Date.now(), mode(), process.env);
        if (edition?.created) console.info('[PrivateRadar] Edition completed', edition.day, 'findings', edition.count);
      } catch {
        digestRetryAfter = Date.now() + 10 * MINUTE;
        console.warn('[PrivateRadar] Edition generation failed; retry scheduled');
      }
    }
  } catch {
    console.warn('[PrivateRadar] Research cycle interrupted; leased work will retry');
  } finally {
    running = false;
  }
}

function wake() {
  if (timer) setImmediate(tick);
}
function start() {
  if (timer || mode() === 'off') return;
  timer = setInterval(tick, 60_000);
  timer.unref();
  wake();
}
function stop() {
  clearInterval(timer);
  timer = undefined;
}

module.exports = { start, stop, wake, runOnce };
