const { createHash, timingSafeEqual } = require('node:crypto');
const { getDB } = require('../db/connection');
const auth = require('../services/auth');

const LIST = '/api/bloomtaxon';
const INGEST = '/api/bloomtaxon/ingest';
const MAX_BODY_BYTES = 64 * 1024;

function isBloomTaxonMember(user, args = process.env) {
  const ids = String(args.EAGLEYE_BLOOMTAXON_MEMBER_IDS || '').split(',').map(s => s.trim());
  return ids.length === 2 && ids.every(id => id && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
    && ids[0] !== ids[1] && user?.status === 'active' && (user.email_verified === true || user.email_verified === 1)
    && ids.includes(String(user.id));
}

function reply(req, res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store, max-age=0',
    'Vary': 'Cookie, Authorization',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  });
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
}

function writerAllowed(header, configuredHash) {
  if (typeof configuredHash !== 'string' || !/^[a-f0-9]{64}$/.test(configuredHash)) return false;
  const match = typeof header === 'string' && header.match(/^Bearer ([a-zA-Z0-9_-]{43,128})$/);
  if (!match) return false;
  return timingSafeEqual(createHash('sha256').update(match[1]).digest(), Buffer.from(configuredHash, 'hex'));
}

function readPayload(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else reject(Object.assign(new Error('Payload too large'), { httpStatus: 413 }));
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { httpStatus: 400 })); }
    });
  });
}

function validDay(day) {
  if (typeof day !== 'string' || !/^20\d{2}-\d\d-\d\d$/.test(day)) return false;
  const date = new Date(day + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function normalize(data) {
  if (!data || !['alert', 'digest'].includes(data.kind) || !validDay(data.day)) return null;
  const { kind, day } = data;
  if (typeof data.title !== 'string' || typeof data.body !== 'string') return null;
  const title = data.title.trim();
  const body = data.body.trim();
  if (!title || title.length > 240 || !body || body.length > 16000) return null;
  if (kind === 'alert' && (typeof data.key !== 'string' || !/^[a-f0-9]{64}$/.test(data.key))) return null;
  if (!Array.isArray(data.sources) || data.sources.length > 20) return null;
  const sources = [];
  for (const source of data.sources) {
    if (typeof source?.label !== 'string' || typeof source?.url !== 'string'
      || source.label.length > 180 || source.url.length > 2048) return null;
    let url;
    try { url = new URL(source.url); } catch { return null; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    sources.push({ label: source.label.trim() || url.hostname, url: url.href });
  }
  return { event_key: kind === 'digest' ? 'digest:' + day : 'alert:' + data.key,
    kind, day, title, body, sources_json: JSON.stringify(sources) };
}

async function handleBloomTaxon(req, res, parsed, options = {}) {
  const { env = process.env, getUser = auth.getSessionUser, db = getDB, preview = false } = options;
  if (parsed.pathname === LIST) {
    const user = getUser(req);
    if (!isBloomTaxonMember(user, env)) return reply(req, res, 404, { error: 'Not Found' });
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(req, res, 405, { error: 'Method not allowed' });
    }
    const kind = parsed.query?.kind;
    const day = parsed.query?.day;
    if ((kind !== undefined && !['alert', 'digest'].includes(kind)) || (day !== undefined && !validDay(day))) {
      return reply(req, res, 400, { error: 'Invalid filter' });
    }
    const data = db()?.prepare(`SELECT kind, day, title, body, sources_json, received_at
      FROM bloomtaxon_radar
      WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR day = ?)
      ORDER BY day DESC, received_at DESC, event_key LIMIT 80`).all(kind ?? null, kind ?? null, day ?? null, day ?? null);
    if (!data) return reply(req, res, 503, { error: 'Radar unavailable' });
    return reply(req, res, 200, { entries: data.map(({ sources_json, ...e }) => ({ ...e, sources: JSON.parse(sources_json) })) });
  }

  // The producer credential can write only here, cannot read, and is never
  // accepted in a query string or as an Eagleye account credential.
  if (preview || !writerAllowed(req.headers.authorization, env.EAGLEYE_BLOOMTAXON_WRITER_SHA256)) {
    return reply(req, res, 404, { error: 'Not Found' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reply(req, res, 405, { error: 'Method not allowed' });
  }
  if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply(req, res, 415, { error: 'Expected application/json' });
  }
  let payload;
  try { payload = await readPayload(req); }
  catch (err) { return reply(req, res, err.httpStatus || 400, { error: 'Invalid payload' }); }
  const item = normalize(payload);
  if (!item) return reply(req, res, 400, { error: 'Invalid entry' });
  const conn = db();
  if (!conn) return reply(req, res, 503, { error: 'Radar unavailable' });
  const result = conn.prepare(`INSERT INTO bloomtaxon_radar (event_key,kind,day,title,body,sources_json)
    VALUES (@event_key,@kind,@day,@title,@body,@sources_json) ON CONFLICT(event_key) DO NOTHING`).run(item);
  return reply(req, res, result.changes ? 201 : 200, { status: result.changes ? 'created' : 'already_present', key: item.event_key });
}

function sendUnavailable(req, res) {
  if (res.headersSent) return res.end();
  return reply(req, res, 503, { error: 'Radar unavailable' });
}

module.exports = { handleBloomTaxon, isBloomTaxonMember, sendUnavailable, LIST, INGEST };
