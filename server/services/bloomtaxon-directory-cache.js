'use strict';

const https = require('node:https');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const { htmlDirectories, sourceRecovery } = require('./bloomtaxon-producer');
const { indexEntries } = require('./bloomtaxon-research-sources');
const { writeTransaction } = require('../db/connection');

const MINUTE = 60000;
const MAX_BYTES = 512 * 1024;
const cache = new Map();
let timer;
let writer;

async function boundedBody(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('response_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The school occasionally serves only the leaf. Fetch missing intermediates
// from the issuer, never from a URL supplied by the peer. Keep root verification.
const PKU_CHAIN = {
  'int-ye2': '97:65:8D:E8:C6:8D:FA:98:AC:E1:E5:02:8A:63:D5:4A:1A:AE:91:1B:3E:21:47:10:76:C6:85:0C:D0:8C:BA:B4',
  'root-ye-by-x2': '0F:C0:90:1C:CA:2B:AE:9E:9F:DB:B0:2D:50:D0:2F:10:94:F7:B3:66:72:08:69:91:B9:E8:97:62:6D:C4:85:F0',
};
let intermediates;
async function htmlEntries(source) {
  const signal = AbortSignal.timeout(10000);
  const get = options => new Promise((resolve, reject) => {
    https.get(source.url, { agent:false, signal, ...options }, resolve).once('error', reject);
  });
  let response;
  try {
    response = await get();
  } catch (error) {
    if (source.id !== 'pku-education' || !['UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(error.code)) throw error;
    intermediates ??= await Promise.all(Object.entries(PKU_CHAIN).map(async ([name, fingerprint]) => {
      const reply = await fetch('https://letsencrypt.org/certs/gen-y/' + name + '.pem', { signal, redirect:'error' });
      if (!reply.ok) {
        await reply.body?.cancel();
        throw new Error('issuer_unavailable');
      }
      const cert = new X509Certificate(await boundedBody(reply.body));
      if (!cert.ca || cert.fingerprint256 !== fingerprint) throw new Error('invalid_intermediate');
      return cert.toString();
    }));
    response = await get({ ca:[...tls.getCACertificates(), ...intermediates], allowPartialTrustChain:false });
  }
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('http_' + response.statusCode);
  }
  const buffer = await boundedBody(response);
  const links = indexEntries({ buffer, url: source.url, contentType: response.headers['content-type'] }, source);
  const entries = links.filter(item => item.date).map(({ date, title, url }) => ({ day: date, title, url }));
  // Both the news and notices sections of this homepage carry dated links.
  // A page missing one of them cannot establish coverage for a failed check.
  if (source.id === 'imast-home' && (entries.length < 8 || entries.length !== links.length
      || !buffer.includes('/ywdt/kxyw/') || !buffer.includes('/xxgk/tzgg/'))) throw new Error('incomplete_home');
  if (!entries.length) throw new Error('directory_unreadable');
  return entries.sort((a, b) => b.day.localeCompare(a.day)).slice(0, 10);
}

async function latestEntries(source) {
  const html = htmlDirectories.find(entry => entry.id === source.id);
  if (html) return htmlEntries(html);
  const url = new URL(source.endpoint);
  const notices = source.id === 'csia-notices';
  const params = new URLSearchParams(source.parameters).toString();
  if (!notices) url.search = params;
  // These fixed domestic publisher endpoints fail at the proxy TLS handshake.
  // Use the same direct, non-redirecting HTTPS transport as school directories.
  const response = await new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: source.method, agent: false, signal: AbortSignal.timeout(10000),
      headers: notices ? { 'Content-Type':source.encoding, 'Content-Length':Buffer.byteLength(params) } : {},
    }, resolve).once('error', reject);
    request.end(notices ? params : undefined);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('http_' + response.statusCode);
  }
  const payload = JSON.parse((await boundedBody(response)).toString('utf8'));
  const records = notices ? payload.data?.content : payload.result?.records;
  const ok = notices ? payload.code === 0 : payload.success === true && payload.code === 200;
  if (!ok || !Array.isArray(records) || !records.length) throw new Error('directory_unavailable');
  const entries = [];
  for (const record of records) {
    const day = record[source.date]?.slice(0, 10);
    const title = notices ? record.name : record.title;
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d{1,30}$/.test(record.id) || typeof title !== 'string' || !title.trim()) {
      throw new Error('invalid_entry');
    }
    const article = source.article.replace('{id}', record.id);
    entries.push({ day, title: title.trim().slice(0, 300), url: article });
  }
  if (!entries.length) throw new Error('directory_unreadable');
  if (source.id === 'aise-home' && (new Set(entries.map(item => item.url)).size !== source.parameters.pageSize
      || entries.length !== source.parameters.pageSize)) throw new Error('incomplete_home');
  return entries.sort((a, b) => b.day.localeCompare(a.day)).slice(0, 10);
}

function persist(id, state) {
  if (!writer) return;
  const now = Date.now();
  writeTransaction(writer, 'bloomtaxon.directory', () => {
    // The first complete read establishes the baseline. Keep the oldest
    // outstanding change across retries, timer ticks and process restarts.
    const previous = writer.prepare('SELECT success_at,entries,review_since FROM bloomtaxon_directory_checks WHERE source_id=?').get(id);
    let reviewSince = previous?.review_since ?? null;
    if (!state.failures && previous?.success_at && ['bjsc-news', 'bj-procurement', 'bj-awards'].includes(id)) {
      const known = new Map(JSON.parse(previous.entries).map(entry => [entry.url, entry.title]));
      if (state.entries.some(entry => known.get(entry.url) !== entry.title)) reviewSince ??= now;
    }
    writer.prepare(`INSERT INTO bloomtaxon_directory_checks
      (source_id, attempted_at, success_at, failures, entries, head_url, scanned, review_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET attempted_at=excluded.attempted_at, failures=excluded.failures,
        review_since=excluded.review_since,
        success_at=COALESCE(excluded.success_at,success_at),
        changed_at=CASE WHEN excluded.failures=0 AND success_at IS NOT NULL AND entries<>excluded.entries
                        THEN excluded.attempted_at ELSE changed_at END,
        entries=CASE WHEN excluded.failures=0 THEN excluded.entries ELSE entries END,
        head_url=CASE WHEN excluded.failures=0 THEN excluded.head_url ELSE head_url END,
        scanned=CASE WHEN excluded.failures=0 THEN excluded.scanned ELSE scanned END`)
      .run(id, now, state.failures ? null : Date.parse(state.checked), state.failures, JSON.stringify(state.entries),
        state.head || null, state.scanned || 0, reviewSince);
  });
}

async function refresh(source, state) {
  try {
    if (source.procurement) {
      const { procurementPage } = require('./bloomtaxon-procurement');
      const { head, entries, scanned } = await procurementPage(source.id, state);
      Object.assign(state, { head, entries, scanned });
    } else {
      state.entries = await latestEntries(source);
      state.scanned = state.entries.length;
    }
    state.checked = new Date().toISOString();
    state.failures = 0;
    state.next = Date.now() + 180 * MINUTE;
    console.info('[BloomTaxon] Directory refreshed', source.id, state.entries.length, state.entries[0]?.day || 'none',
      'scanned', state.scanned);
  } catch (error) {
    state.failures++;
    state.next = Date.now() + Math.min(180, 5 * 2 ** Math.min(state.failures - 1, 6)) * MINUTE;
    console.warn('[BloomTaxon] Directory refresh failed', source.id, error.cause?.code || error.code ||
      (/^http_\d{3}$/.test(error.message) ? error.message : error.name), new Date(state.next).toISOString());
  } finally {
    state.busy = false;
    try { persist(source.id, state); }
    catch (error) {
      state.next = Date.now() + 5 * MINUTE;
      console.warn('[BloomTaxon] Directory persistence failed', source.id, error.code || error.name);
    }
  }
}

function directorySnapshot(sources = sourceRecovery.sources) {
  return sources.map(source => {
    const state = cache.get(source.id) || { entries: [], checked: null, next: 0, failures: 0 };
    cache.set(source.id, state);
    if (!state.busy && state.next <= Date.now()) {
      state.busy = true;
      void refresh(source, state);
    }
    return { id: source.id, status: state.failures ? 'degraded' : state.checked ? 'ok' : 'pending',
      last_success_at: state.checked, scanned: state.scanned, entries: state.entries.slice(0, 20),
      truncated: state.entries.length > 20 };
  });
}

// The producer may be offline. Keep collecting directory evidence independently
// of deliveries without starting the local research or publishing pipeline.
function start(db) {
  if (timer) return;
  writer = db;
  for (const row of db.prepare('SELECT * FROM bloomtaxon_directory_checks').all()) {
    cache.set(row.source_id, { entries: JSON.parse(row.entries), head: row.head_url, scanned: row.scanned,
      checked: row.success_at ? new Date(row.success_at).toISOString() : null, failures: row.failures, next: 0 });
  }
  timer = setInterval(directorySnapshot, MINUTE);
  timer.unref();
  directorySnapshot();
}

function stop() {
  clearInterval(timer);
  timer = undefined;
  writer = undefined;
}

module.exports = { directorySnapshot, start, stop };
