'use strict';

const { insertEntry, insertDigest } = require('./bloomtaxon-feed-store');
const { DAY, HOUR } = require('./bloomtaxon-topics');
const { beijingDay } = require('./bloomtaxon-edition');
const { currentOpportunities, activeOpportunities } = require('./bloomtaxon-opportunities');
const { latest, DEFAULT_PLAN, MANDATE } = require('./bloomtaxon-ecosystem');
const { catalog } = require('./bloomtaxon-research-sources');
const { pendingChecks } = require('./bloomtaxon-producer');

// Feed content, its structured observations and the optional check receipt commit together.
// A standalone check never creates an alert. Replaying a delivery cannot revise its facts.
function deliver(db, item, pdf, { run, findings }, now) {
  const key = item ? item.event_key : 'run:' + run.run_id;
  const day = item ? item.day : beijingDay(run.finished_at);
  return db.transaction(() => {
    if (item) {
      const result = pdf ? insertDigest(db, item, pdf) : insertEntry(db, item);
      if (!result.changes) return { key, status: 'already_present' };
    }
    if (run) {
      const added = db.prepare('INSERT INTO bloomtaxon_cloud_runs(run_id,finished_at,received_at,status,report,handover) '
        + 'VALUES (?,?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING')
        .run(run.run_id,run.finished_at,now,run.status,JSON.stringify(run),Number(run.handover === 'sage-v1'));
      if (!item && !added.changes) return { key, status: 'already_present' };
      if (added.changes) {
        for (const check of run.source_checks || []) {
          if (check.status !== 'ok' || !check.listed) continue;
          db.prepare(`UPDATE bloomtaxon_directory_checks SET review_since=NULL
            WHERE source_id=? AND review_since IS NOT NULL AND review_since<?
              AND COALESCE(changed_at,0)<?`).run(check.id, run.finished_at, run.finished_at);
        }
      }
    }
    if (findings.length) {
      const add = db.prepare('INSERT INTO bloomtaxon_cloud_findings(delivery_key,event_id,day,observed_at,received_at,record) '
        + 'VALUES (?,?,?,?,?,?)');
      for (const card of findings) {
        add.run(key,card.event_id,day,run?.finished_at ?? now,now,JSON.stringify({ ...card, first_found:day }));
      }
    }
    return { key, status:'created' };
  }).immediate();
}

// The producer's acknowledgement reports readiness only. It never changes server mode.
function acknowledged(db) {
  return !!db.prepare('SELECT 1 FROM bloomtaxon_cloud_runs WHERE handover=1 LIMIT 1').get();
}

// Keep a check's actual receipt even when the newest run covered other sources.
// An absent reason on a legacy receipt is unknown, never evidence of filtering.
function receiptHistory(db, now) {
  const first = beijingDay(now - 3 * DAY);
  const since = Date.parse(first + 'T00:00:00+08:00');
  const days = new Map();
  const sources = new Map();
  const rows = db.prepare('SELECT run_id,finished_at,received_at,report FROM bloomtaxon_cloud_runs '
    + 'WHERE finished_at>=? ORDER BY finished_at DESC,received_at DESC LIMIT 512').all(since);
  for (const row of rows) {
    const run = JSON.parse(row.report);
    const day = beijingDay(row.finished_at);
    if (!days.has(day)) days.set(day, { day, runs:0, partial:0, failed:0, new_events:0, zero_reasons:{} });
    const counts = days.get(day);
    counts.runs++;
    if (run.status === 'failed' || run.status === 'partial') counts[run.status]++;
    counts.new_events += run.new_events;
    if (!run.new_events) {
      const reason = run.zero_reason || 'unreported';
      counts.zero_reasons[reason] = (counts.zero_reasons[reason] || 0) + 1;
    }
    for (const check of run.source_checks || []) {
      if (!sources.has(check.id)) {
        sources.set(check.id, { ...check, run_id:row.run_id,
          finished_at:row.finished_at, received_at:row.received_at });
      }
    }
  }
  return { days:[...days.values()], source_checks:[...sources.values()], capped:rows.length === 512 };
}

function status(db, now) {
  const row = db.prepare('SELECT report FROM bloomtaxon_cloud_runs ORDER BY finished_at DESC LIMIT 1').get();
  const run = row ? JSON.parse(row.report) : null;
  const success = db.prepare("SELECT finished_at FROM bloomtaxon_cloud_runs WHERE status!='failed' "
    + 'ORDER BY finished_at DESC LIMIT 1').get()?.finished_at ?? null;
  const received = db.prepare('SELECT received_at FROM bloomtaxon_radar WHERE kind=? ORDER BY received_at DESC LIMIT 1');
  const today = beijingDay(now);
  const cutoff = Date.parse(today + 'T09:15:00+08:00');
  const due = now >= cutoff ? today : beijingDay(now - DAY);
  const delivered = db.prepare('SELECT 1 FROM bloomtaxon_digest_pdf WHERE event_key=?').get('digest:' + due);
  const directories = db.prepare(`SELECT source_id AS id,success_at,failures,scanned,review_since,
    json_array_length(entries) AS listed, json_extract(entries,'$[0].day') AS latest_date
    FROM bloomtaxon_directory_checks ORDER BY source_id`).all();
  return { last_alert_at: Date.parse(received.get('alert')?.received_at) || null,
    last_digest_at: Date.parse(received.get('digest')?.received_at) || null, last_success_at:success, run,
    acknowledged:acknowledged(db), stale: !!run && (!success || now - success > 4 * HOUR), digest_due: !delivered,
    receipts:receiptHistory(db,now), pending_rechecks:pendingChecks(db), local_directories:directories };
}

// An older delivery arriving late must not reopen a superseded or closed opportunity.
function observations(db, today, now) {
  const version = 'NOT EXISTS (SELECT 1 FROM bloomtaxon_cloud_findings v WHERE v.event_id=f.event_id '
    + 'AND (v.day,v.observed_at,v.received_at,v.rowid)>(f.day,f.observed_at,f.received_at,f.rowid))';
  // Local evidence reviews must not advance the latest Sage delivery.
  const latest = db.prepare("SELECT day FROM bloomtaxon_cloud_findings WHERE delivery_key NOT LIKE 'review:%' ORDER BY day DESC LIMIT 1").get();
  const cards = latest ? db.prepare("SELECT record FROM bloomtaxon_cloud_findings f WHERE f.day=? AND "
    + "f.delivery_key NOT LIKE 'review:%' AND "
    + version + " AND json_extract(record,'$.opportunity') IS NULL AND COALESCE(json_extract(record,'$.change_type'),'')!='closed' "
    + 'ORDER BY observed_at DESC, received_at DESC LIMIT 12').all(latest.day).map(row => JSON.parse(row.record)) : [];
  const reviews = db.prepare("SELECT record FROM bloomtaxon_cloud_findings f WHERE f.delivery_key LIKE 'review:%' "
    + 'AND f.day>=? AND ' + version + ' ORDER BY day DESC,observed_at DESC LIMIT 50')
    .all(beijingDay(now - 6 * DAY)).map(row => JSON.parse(row.record));
  const rows = db.prepare('SELECT record FROM bloomtaxon_cloud_findings f WHERE '
    + "json_extract(record,'$.opportunity') IS NOT NULL AND " + version
    + ' ORDER BY day DESC,observed_at DESC LIMIT 120').all().map(row => JSON.parse(row.record));
  const cloudUrls = new Set(rows.map(item => item.sources[0].url));
  const cloud = rows.filter(item => item.change_type !== 'closed')
    .map(item => ({ subject_key:item.event_id, item }));
  const previous = activeOpportunities(db,today,'shadow',now)
    .filter(item => !item.sources.some(source => cloudUrls.has(source.url)))
    .map(item => ({ subject_key:'local:' + item.sources[0].url, item }));
  return {
    report: latest ? { origin:'external', day:latest.day, findings:cards } : null, reviews,
    opportunities: currentOpportunities([...cloud,...previous],today,now),
  };
}

function workspace(db, now) {
  const { report, opportunities, reviews } = observations(db,beijingDay(now),now);
  const editions = db.prepare("SELECT day,entry_count,pdf IS NOT NULL AS has_pdf FROM bloomtaxon_research_editions "
    + "WHERE mode='shadow' AND pdf IS NOT NULL ORDER BY day DESC LIMIT 7").all();
  return { mode:'external', cloud:status(db,now), opportunities, editions,
    ecosystem:report ? {report} : latest(db), findings:reviews, topics:[] };
}

function researchContext(db, now) {
  const { opportunities } = observations(db,beijingDay(now),now);
  const recent = db.prepare('SELECT day,title,substr(body,1,360) summary,received_at,'
    + "json_extract(sources_json,'$[0].url') url FROM bloomtaxon_radar WHERE kind='alert' "
    + "AND received_at>=? ORDER BY day DESC,received_at DESC LIMIT 40").all(new Date(now - 7*DAY).toISOString());
  const events = db.prepare("SELECT event_id,day,json_extract(record,'$.title') title,json_extract(record,'$.change_type') change_type "
    + 'FROM bloomtaxon_cloud_findings ORDER BY day DESC,observed_at DESC LIMIT 40').all();
  const watchlist = db.prepare("SELECT topic,scope,focus,cadence,ends_at FROM bloomtaxon_topics "
    + "WHERE id NOT LIKE 'bloomtaxon-auto-%' AND paused=0 AND ends_at>? LIMIT 12").all(now);
  return { as_of:new Date(now).toISOString(), mandate:MANDATE, directions:DEFAULT_PLAN,
    sources:catalog({}).map(({label,url,focus}) => ({label,url,focus})), watchlist,
    recent, events, opportunities:opportunities.map(({event_id,title,deadlines,sources}) =>
      ({event_id,title,deadlines,url:sources[0].url})), last_success_at:status(db,now).last_success_at };
}

module.exports = { deliver, workspace, researchContext, acknowledged };
