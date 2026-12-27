const { getDB } = require('../db/connection');
const { hash, mode, localResearch, claim, MINUTE, HOUR, DAY } = require('./bloomtaxon-topics');
const { fetchDocuments, findCandidates, opportunityFocus } = require('./bloomtaxon-research-sources');
const { verifyCandidate, identifier, signature, materiallyChanged } = require('./bloomtaxon-evidence');
const { insertEntry } = require('./bloomtaxon-feed-store');
const { beijingDay, findingBody, completeEdition } = require('./bloomtaxon-edition');
const ecosystem = require('./bloomtaxon-ecosystem');

function recordChanges(db, topic, changes, result, now, runMode, publishOpportunities) {
  return db.transaction(() => {
    const lease = db.prepare('SELECT 1 FROM bloomtaxon_topics WHERE id=? AND lease_token=? AND lease_until>? AND ends_at>?')
      .get(topic.id, topic.lease_token, now, now);
    if (!lease) return;
    for (const change of changes) {
      const url = change.result.url || change.candidate.url;
      const { record, state } = change.result;
      const { title, date, index } = change.candidate;
      const check = db.prepare('INSERT INTO bloomtaxon_research_checks VALUES (?,?,?,?,?,?) '
        + 'ON CONFLICT(topic_id,url) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,discovery=excluded.discovery '
        + 'RETURNING first_seen').get(topic.id, change.candidate.url, state, now, now,
        JSON.stringify({ title, date, index, canonical: url, fingerprint: change.result.fingerprint }));
      if (!record) continue;
      const subject = hash(identifier(record.subject));
      const existing = db.prepare('SELECT record FROM bloomtaxon_research_events WHERE url=? OR subject_key=? '
        + 'ORDER BY found_at DESC LIMIT 1').get(url, subject);
      const previous = existing && JSON.parse(existing.record);
      if (previous && !materiallyChanged(previous, record)) continue;
      // An older announcement may only yield an update if the official page supplies a fresh revision date.
      if (previous && !record.opportunity && record.official_date < beijingDay(now - 7 * DAY)
        && (!record.revision_date || record.revision_date < beijingDay(now - 7 * DAY))) continue;
      const key = 'alert:' + hash(subject + ':' + signature(record.claims));
      record.first_found = beijingDay(check.first_seen);
      const inserted = db.prepare('INSERT INTO bloomtaxon_research_events VALUES (?,?,?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING')
        .run(key, topic.id, url, subject, now, JSON.stringify(record), runMode);
      if (!inserted.changes) continue;
      // The external producer owns the official PDF. Only verified policy and school
      // notices can opt in to the private alert stream independently of that edition.
      const timely = previous || record.deadline_date || record.official_date >= beijingDay(now - 7 * DAY)
        || record.revision_date >= beijingDay(now - 7 * DAY);
      const deliver = record.opportunity ? timely && (runMode === 'publish' || publishOpportunities) : runMode === 'publish';
      const covered = deliver && !previous && db.prepare("SELECT 1 FROM bloomtaxon_radar r, json_each(r.sources_json) src "
        + "WHERE r.kind='alert' AND json_extract(src.value,'$.url')=? LIMIT 1").get(url);
      if (deliver && !covered) {
        insertEntry(db, { event_key: key, kind: 'alert', day: beijingDay(now),
          title: record.title, body: findingBody(record), sources_json: JSON.stringify(record.sources) });
      }
      result.new_findings++;
    }
    const retry = result.state === 'unavailable' || result.state === 'partial' ? Math.min(topic.cadence, HOUR) : topic.cadence;
    db.prepare('UPDATE bloomtaxon_topics SET last_run_at=?,last_result=?,due_at=?,lease_until=0,lease_token=NULL WHERE id=?')
      .run(now, JSON.stringify(result), Math.min(now + retry, topic.ends_at), topic.id);
    return result;
  }).immediate();
}

async function checkTopic(db, topic, env, clock, assess) {
  const runMode = mode(env);
  const today = beijingDay(clock());
  const { get, count } = fetchDocuments();
  const priorChecks = db.prepare('SELECT * FROM bloomtaxon_research_checks WHERE topic_id=? '
    + 'ORDER BY checked_at LIMIT 180').all(topic.id);
  const changes = [];
  let coverage;
  try {
    const found = await findCandidates(topic, priorChecks, env, get, today, clock() - Math.min(topic.cadence, HOUR) / 2);
    coverage = found.coverage;
    const checks = await Promise.all(found.candidates.map(async candidate => {
      const stored = db.prepare('SELECT record FROM bloomtaxon_research_events WHERE url=? ORDER BY found_at DESC LIMIT 1')
        .get(candidate.canonical || candidate.url);
      const prior = stored ? JSON.parse(stored.record) : null;
      try {
        const result = await verifyCandidate(candidate, topic, today, get, prior, assess, clock);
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
  const result = { state, coverage, followups: changes.length,
    unverified: changes.filter(change => !change.result.record && change.result.state !== 'unchanged').length,
    model_unavailable: changes.some(change => change.result.state === 'model_unavailable'), requests: count(), new_findings: 0 };
  if (!localResearch(env)) return;
  return recordChanges(db, topic, changes, result, clock(), runMode,
    env.EAGLEYE_BLOOMTAXON_OPPORTUNITY_ALERTS === '1' && opportunityFocus(topic.focus));
}

let timer;
let running = false;
let digestRetryAfter = 0;
let watchesDay;

async function runOnce({ db = getDB(), env = process.env, clock = Date.now, assess } = {}) {
  if (!db || !localResearch(env)) return {};
  const topic = claim(db, clock());
  const result = topic ? await checkTopic(db, topic, env, clock, assess) : null;
  return { topic: result, edition: await completeEdition(db, clock(), mode(env), env) };
}

async function tick() {
  if (!timer || running || !localResearch()) return;
  running = true;
  try {
    const db = getDB();
    if (!db) return;
    const day = beijingDay(Date.now());
    if (watchesDay !== day) {
      ecosystem.ensureWatches(db, Date.now());
      watchesDay = day;
    }
    const study = await ecosystem.runDaily(db);
    if (study) {
      console.info('[BloomTaxon] Ecosystem cycle', study.state, 'planner', study.planner,
        'searches', study.coverage.searches, 'sources', study.coverage.readable,
        'decision cards', study.findings, 'model', study.modelAvailable ? 'completed' : 'unavailable');
    }
    if (!timer || !localResearch()) return;
    const topic = claim(db, Date.now());
    if (topic) {
      const result = await checkTopic(db, topic, process.env, Date.now);
      if (result) console.info('[BloomTaxon] Research completed', topic.focus, result.state, 'requests', result.requests, 'new', result.new_findings);
    }
    if (timer && Date.now() >= digestRetryAfter) {
      try {
        const edition = await completeEdition(db, Date.now(), mode(), process.env);
        if (edition?.created) console.info('[BloomTaxon] Edition completed', edition.day, 'findings', edition.count);
      } catch {
        digestRetryAfter = Date.now() + 10 * MINUTE;
        console.warn('[BloomTaxon] Edition generation failed; retry scheduled');
      }
    }
  } catch {
    console.warn('[BloomTaxon] Research cycle interrupted; leased work will retry');
  } finally {
    running = false;
  }
}

function wake() {
  if (timer) setImmediate(tick);
}
function start() {
  if (mode() === 'external') {
    require('./bloomtaxon-directory-cache').start(getDB());
    return;
  }
  if (timer || !localResearch()) return;
  timer = setInterval(tick, 60_000);
  timer.unref();
  wake();
}
function stop() {
  if (mode() === 'external') require('./bloomtaxon-directory-cache').stop();
  clearInterval(timer);
  timer = undefined;
}

module.exports = { start, stop, wake, runOnce };
