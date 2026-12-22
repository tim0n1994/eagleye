// Opt-in private projections for the weekly report. The caller must have the
// separate proxy grant before any of these queries or files are opened.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { safeText } = require('./research');

const sources = new Map([
  ['bloomtaxon-weekly', 'all'], ['bloomtaxon-cards', 'card'],
  ['bloomtaxon-alerts', 'alert'], ['bloomtaxon-digests', 'digest'],
  ['bloomtaxon-legacy', 'legacy'], ['bloomtaxon-education', 'education'],
]);
const DAY = 86400000;
const pdfCache = new Map();
let history;

function archive() {
  if (!history) {
    const file = process.env.EAGLEYE_MCP_WEEKLY_ARCHIVE;
    history = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : { legacy: {}, digests: {} };
  }
  return history;
}

function dayStart(day, fallback) {
  if (day === undefined) return fallback;
  const t = Date.parse(day + 'T00:00:00+08:00');
  if (!/^20\d\d-\d\d-\d\d$/.test(day) || !Number.isFinite(t)
      || new Date(t + 8 * 3600000).toISOString().slice(0, 10) !== day) throw new Error('Invalid Beijing date');
  return t;
}

// Preserve announcement IDs in query strings, but never forward access links.
function publicLink(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !url.hostname.includes('.') || /(^|[.-])mcp([.-]|$)|\.local$|^[\d.]+$/i.test(url.hostname) ||
        /\/(mcp|secret|token|password|api[-_]?key|credentials?)(\/|$)/i.test(decodeURIComponent(url.pathname))) return null;
    for (const key of url.searchParams.keys()) {
      if (/token|secret|api[-_]?key|^key$|password|auth|signature|^sig$|credential/i.test(key)) return null;
    }
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function links(items) {
  return (items || []).flatMap(item => {
    const url = !item.query_redacted && publicLink(item.url);
    if (!url) return [];
    const source = { url, label: safeText(item.label, 180) };
    if (item.quote) source.quote = safeText(item.quote, 2400);
    return [source];
  });
}

function assessment(card) {
  const result = { sources: links(card.sources), evidence: links(card.evidence) };
  for (const field of ['event_id','title','lane','facts','impact','next','gap','official_date','priority',
    'freshness','change_type','market','opportunity','eligibility','access','support']) {
    if (card[field]) result[field] = safeText(card[field], 3200);
  }
  result.deadlines = (card.deadlines || []).map(d => ({ day: d.day, display: safeText(d.display, 320) }));
  return result;
}

// A late replay cannot override a newer card. Keep corrections and closures in
// the result so they can retire earlier conclusions in the weekly ledger.
const CURRENT = 'NOT EXISTS (SELECT 1 FROM bloomtaxon_cloud_findings v WHERE v.event_id=f.event_id ' +
  'AND (v.day,v.observed_at,v.received_at,v.rowid)>(f.day,f.observed_at,f.received_at,f.rowid))';

function search(db, args) {
  const kind = sources.get(args.source_id);
  const from = dayStart(args.date_from, 0);
  const end = dayStart(args.date_to, Date.UTC(2100, 0, 1)) + DAY;
  if (!kind || end <= from || args.min_score !== undefined) throw new Error('Invalid private source filter');
  const q = (args.query || '').trim().toLowerCase();
  const offset = Math.min(args.offset || 0, 1000000);
  const limit = Math.min(args.limit || 12, 24);
  const take = offset + limit + 1;
  const since = new Date(from).toISOString();
  const before = new Date(end).toISOString();
  const rows = [];
  // Do not mix the weekly report's own conclusions into the Sage evidence feed.
  if (kind === 'education') {
    const issues = db.prepare("SELECT 'bt:education:'||week_end id, 'education' kind, week_end, " +
      "seq,revision,sha256,received_at,summary,json_array_length(findings) finding_count " +
      "FROM bloomtaxon_weekly w WHERE received_at>=? AND received_at<? AND NOT EXISTS " +
      "(SELECT 1 FROM bloomtaxon_weekly n WHERE n.week_end=w.week_end AND n.revision>w.revision) " +
      "AND (?='' OR instr(lower(week_end||' '||summary||' '||report||' '||findings),?)) " +
      "ORDER BY seq DESC LIMIT ? OFFSET ?").all(since, before, q, q, limit + 1, offset);
    return { source_id: args.source_id, date_basis: 'received_at_Asia/Shanghai',
      records: issues.slice(0, limit), next_offset: issues.length > limit ? offset + limit : null };
  }
  if (kind === 'all' || kind === 'card') {
    rows.push(...db.prepare("SELECT 'bt:card:'||f.rowid AS id, 'card' kind, day, received_at, event_id, " +
      "json_extract(record,'$.title') title, json_extract(record,'$.lane') category, " +
      "json_extract(record,'$.change_type') change_type, substr(json_extract(record,'$.facts'),1,180) summary, " +
      "json_extract(record,'$.sources[0].url') url FROM bloomtaxon_cloud_findings f " +
      "WHERE received_at>=? AND received_at<? AND " + CURRENT +
      " AND (?='' OR instr(lower(record),?)) ORDER BY received_at DESC, id LIMIT ?")
      .all(from, end, q, q, take).map(row => ({ ...row, received_at: new Date(row.received_at).toISOString() })));
  }
  if (['all', 'alert', 'digest'].includes(kind)) {
    const matchedPDFs = q && kind !== 'alert' ? [...Object.entries(archive().digests), ...pdfCache]
      .filter(([, body]) => body.toLowerCase().includes(q)).map(([key]) => key) : [];
    rows.push(...db.prepare("SELECT 'bt:'||event_key id,kind,day,received_at,title,substr(body,1,180) summary, " +
      "json_extract(sources_json,'$[0].url') url FROM bloomtaxon_radar WHERE received_at>=? AND received_at<? " +
      "AND (?='all' OR kind=?) AND (?='' OR instr(lower(title||' '||body||' '||sources_json),?) " +
      "OR event_key IN (SELECT value FROM json_each(?))) ORDER BY received_at DESC, id LIMIT ?")
      .all(since, before, kind, kind, q, q, JSON.stringify(matchedPDFs), take));
  }
  if (kind === 'legacy') {
    for (const [ref, record] of Object.entries(archive().legacy)) {
      const t = dayStart(record.day);
      if (t >= from && t < end && (!q || JSON.stringify(record).toLowerCase().includes(q))) {
        rows.push({ id: 'bt:' + ref, kind: record.kind, day: record.day, title: record.title,
          summary: record.facts, url: record.sources?.[0]?.url });
      }
    }
  }
  rows.sort((a, b) => (b.received_at || b.day).localeCompare(a.received_at || a.day)
    || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
  const records = rows.slice(offset, offset + limit).map(({ url, summary, title, ...row }) =>
    ({ ...row, title: safeText(title, 300), summary: safeText(summary, 180), source_url: publicLink(url) }));
  const last = db.prepare("SELECT finished_at FROM bloomtaxon_cloud_runs WHERE status='ok' ORDER BY finished_at DESC LIMIT 1").get();
  const check = db.prepare('SELECT finished_at,status FROM bloomtaxon_cloud_runs ORDER BY finished_at DESC LIMIT 1').get();
  return { source_id: args.source_id, date_basis: kind === 'legacy' ? 'archive_day' : 'received_at_Asia/Shanghai',
    latest_check: check ? { finished_at: new Date(check.finished_at).toISOString(), status: check.status } : null,
    last_successful_run: last ? new Date(last.finished_at).toISOString() : null,
    records, next_offset: rows.length > offset + limit ? offset + limit : null };
}

// The official PDF for a day is immutable. Only parse a new issue if its
// detail is requested. Do not send the document, inherit secrets or rerender.
async function digestText(db, key) {
  const stored = archive().digests[key] || pdfCache.get(key);
  if (stored) return stored;
  const binary = process.env.EAGLEYE_MCP_PDFTOTEXT;
  if (!binary) return null;
  const row = db.prepare('SELECT pdf FROM bloomtaxon_digest_pdf WHERE event_key=?').get(key);
  if (!row) return null;
  const text = await new Promise(resolve => {
    const child = execFile(binary, ['-enc', 'UTF-8', '-', '-'], {
      timeout: 4500, maxBuffer: 128 * 1024, env: { PATH: '/usr/bin:/bin' },
    }, (err, stdout) => resolve(err ? null : stdout.trim()));
    child.stdin.on('error', () => resolve(null));
    child.stdin.end(row.pdf);
  });
  if (text) {
    if (pdfCache.size >= 32) pdfCache.delete(pdfCache.keys().next().value);
    pdfCache.set(key, text);
  }
  return text;
}

async function detail(db, id) {
  const ref = id.slice(3);
  if (/^education:20\d\d-\d\d-\d\d$/.test(ref)) {
    const row = db.prepare('SELECT week_end,revision,seq,received_at,sha256,summary,report,findings ' +
      'FROM bloomtaxon_weekly WHERE week_end=? ORDER BY revision DESC LIMIT 1').get(ref.slice(10));
    if (row) return { id, kind: 'education', ...row, findings: JSON.parse(row.findings) };
  }
  if (/^card:\d+$/.test(ref)) {
    const row = db.prepare('SELECT f.rowid,day,record,received_at,observed_at FROM bloomtaxon_cloud_findings f ' +
      'WHERE event_id=(SELECT event_id FROM bloomtaxon_cloud_findings WHERE rowid=?) AND ' + CURRENT).get(ref.slice(5));
    if (row) {
      return { id: 'bt:card:' + row.rowid, kind: 'card', day: row.day,
        received_at: new Date(row.received_at).toISOString(), observed_at: new Date(row.observed_at).toISOString(),
        ...assessment(JSON.parse(row.record)) };
    }
  } else if (/^legacy(?:-event)?:[a-f0-9]{16}$/.test(ref)) {
    const row = archive().legacy[ref];
    if (row) return { id, kind: row.kind, day: row.day, historical_only: true, ...assessment(row) };
  } else if (/^(?:alert:[a-f0-9]{64}|digest:20\d\d-\d\d-\d\d)$/.test(ref)) {
    const row = db.prepare('SELECT day,kind,title,body,sources_json,received_at FROM bloomtaxon_radar WHERE event_key=?').get(ref);
    if (row) {
      const result = { id, kind: row.kind, day: row.day, title: safeText(row.title, 300),
        received_at: row.received_at, body: safeText(row.body, 16000), sources: links(JSON.parse(row.sources_json)) };
      if (row.kind === 'digest') {
        const extra = archive().digest_links?.[ref] || [];
        const known = new Set(result.sources.map(s => s.url));
        result.sources.push(...links(extra).filter(s => !known.has(s.url)));
        const text = await digestText(db, ref);
        result.pdf_text = text ? safeText(text, 24000) : null;
      }
      return result;
    }
  }
  throw new Error('Private record unavailable');
}

module.exports = { sources, search, detail };
