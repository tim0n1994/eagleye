const { createHash, timingSafeEqual } = require('node:crypto');
const { getDB } = require('../db/connection');
const auth = require('../services/auth');
const { MAX_ENCODED_BYTES, decodePdf, validatePdf } = require('../services/bloomtaxon-pdf');

const LIST = '/api/bloomtaxon';
const INGEST = '/api/bloomtaxon/ingest';
const PDF = '/api/bloomtaxon/digest-pdf';
const INGEST_PDF = INGEST + '/pdf';
const routes = new Set([LIST, INGEST, PDF, INGEST_PDF]);
const MAX_BODY_BYTES = 64 * 1024;
const PRIVATE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Vary': 'Cookie, Authorization',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};
function isBloomTaxonMember(user, args = process.env) {
  const ids = String(args.EAGLEYE_BLOOMTAXON_MEMBER_IDS || '').split(',').map(s => s.trim());
  return ids.length === 2 && ids.every(id => id && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
    && ids[0] !== ids[1] && user?.status === 'active' && (user.email_verified === true || user.email_verified === 1)
    && ids.includes(String(user.id));
}

function reply(req, res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...PRIVATE_HEADERS,
  });
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
}

function writerAllowed(header, configuredHash) {
  if (typeof configuredHash !== 'string' || !/^[a-f0-9]{64}$/.test(configuredHash)) return false;
  const match = typeof header === 'string' && header.match(/^Bearer ([a-zA-Z0-9_-]{43,128})$/);
  if (!match) return false;
  return timingSafeEqual(createHash('sha256').update(match[1]).digest(), Buffer.from(configuredHash, 'hex'));
}

function readPayload(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else reject(Object.assign(new Error('Payload too large'), { httpStatus: 413 }));
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > limit) return;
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
  if (!title || title.length > 240 || (kind === 'alert' && !body) || body.length > 16000) return null;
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

function readPdf(req, res, parsed, db) {
  const { day, download } = parsed.query || {};
  if (!validDay(day) || (download !== undefined && download !== '1')) return reply(req, res, 400, { error: 'Invalid filter' });
  const conn = db();
  if (!conn) return reply(req, res, 503, { error: 'Radar unavailable' });
  const columns = req.method === 'HEAD' ? 'length(pdf) AS bytes' : 'pdf, length(pdf) AS bytes';
  const row = conn.prepare(`SELECT ${columns} FROM bloomtaxon_digest_pdf WHERE event_key = ?`).get('digest:' + day);
  if (!row) return reply(req, res, 404, { error: 'Not Found' });
  const disposition = download === '1' ? 'attachment' : 'inline';
  res.writeHead(200, {
    ...PRIVATE_HEADERS,
    'Content-Type': 'application/pdf',
    'Content-Length': row.bytes,
    'Content-Disposition': `${disposition}; filename="bloomtaxon-${day}.pdf"`,
    'Content-Security-Policy': "frame-ancestors 'self'",
    'X-Frame-Options': 'SAMEORIGIN',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(row.pdf);
}

function insertEntry(conn, item) {
  return conn.prepare(`INSERT INTO bloomtaxon_radar (event_key,kind,day,title,body,sources_json)
    VALUES (@event_key,@kind,@day,@title,@body,@sources_json) ON CONFLICT(event_key) DO NOTHING`).run(item);
}

async function handleBloomTaxon(req, res, parsed, options = {}) {
  const { env = process.env, getUser = auth.getSessionUser, db = getDB, preview = false } = options;
  if (parsed.pathname === LIST || parsed.pathname === PDF) {
    const user = getUser(req);
    if (!isBloomTaxonMember(user, env)) return reply(req, res, 404, { error: 'Not Found' });
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(req, res, 405, { error: 'Method not allowed' });
    }
    if (parsed.pathname === PDF) return readPdf(req, res, parsed, db);
    const kind = parsed.query?.kind;
    const day = parsed.query?.day;
    if ((kind !== undefined && !['alert', 'digest'].includes(kind)) || (day !== undefined && !validDay(day))) {
      return reply(req, res, 400, { error: 'Invalid filter' });
    }
    const data = db()?.prepare(`SELECT kind, day, title, body, sources_json, received_at,
      EXISTS(SELECT 1 FROM bloomtaxon_digest_pdf WHERE event_key = r.event_key) AS has_pdf
      FROM bloomtaxon_radar r
      WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR day = ?)
      ORDER BY day DESC, received_at DESC, event_key LIMIT 80`).all(kind ?? null, kind ?? null, day ?? null, day ?? null);
    if (!data) return reply(req, res, 503, { error: 'Radar unavailable' });
    return reply(req, res, 200, { entries: data.map(({ sources_json, has_pdf, ...e }) =>
      ({ ...e, has_pdf: Boolean(has_pdf), sources: JSON.parse(sources_json) })) });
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
  const withPdf = parsed.pathname === INGEST_PDF;
  let payload;
  try { payload = await readPayload(req, MAX_BODY_BYTES + (withPdf ? MAX_ENCODED_BYTES : 0)); }
  catch (err) { return reply(req, res, err.httpStatus || 400, { error: 'Invalid payload' }); }
  if (!withPdf && payload?.kind === 'digest') {
    return reply(req, res, 422, { error: 'Submit the PDF digest to ' + INGEST_PDF });
  }
  if (withPdf && payload?.kind !== undefined && payload.kind !== 'digest') return reply(req, res, 400, { error: 'Invalid entry' });
  const item = normalize(withPdf ? { ...payload, kind: 'digest', body: payload?.body ?? '', sources: payload?.sources ?? [] } : payload);
  if (!item) return reply(req, res, 400, { error: 'Invalid entry' });
  let pdf;
  if (withPdf) {
    if (typeof payload?.pdf_base64 === 'string' && (payload.pdf_base64.length > MAX_ENCODED_BYTES ||
      (payload.pdf_base64.length === MAX_ENCODED_BYTES && !payload.pdf_base64.endsWith('=')))) {
      return reply(req, res, 413, { error: 'PDF exceeds 8 MiB' });
    }
    pdf = decodePdf(payload?.pdf_base64);
    if (!pdf || !await validatePdf(pdf)) return reply(req, res, 422, { error: 'Invalid PDF' });
  }
  const conn = db();
  if (!conn) return reply(req, res, 503, { error: 'Radar unavailable' });
  const result = withPdf ? conn.transaction(() => {
    insertEntry(conn, item);
    return conn.prepare(`INSERT INTO bloomtaxon_digest_pdf(event_key,pdf) VALUES (?,?)
      ON CONFLICT(event_key) DO NOTHING`).run(item.event_key, pdf);
  })() : insertEntry(conn, item);
  return reply(req, res, result.changes ? 201 : 200, { status: result.changes ? 'created' : 'already_present', key: item.event_key });
}

function sendUnavailable(req, res) {
  if (res.headersSent) return res.end();
  return reply(req, res, 503, { error: 'Radar unavailable' });
}

module.exports = { handleBloomTaxon, isBloomTaxonMember, sendUnavailable, routes };
