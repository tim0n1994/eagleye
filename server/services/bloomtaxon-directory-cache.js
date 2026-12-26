'use strict';

const https = require('node:https');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const schools = require('./bloomtaxon-school-sources');
const { indexEntries } = require('./bloomtaxon-research-sources');

const SCHOOL_IDS = new Map([['www.rdfz.cn', 'rdfz-notices'], ['www.gse.pku.edu.cn', 'pku-education']]);
const schoolDirectories = schools.filter(source => SCHOOL_IDS.has(new URL(source.url).hostname))
  .map(source => ({ ...source, id: SCHOOL_IDS.get(new URL(source.url).hostname) }));
const MINUTE = 60000;
const MAX_BYTES = 512 * 1024;
const cache = new Map();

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
async function schoolEntries(source) {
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
  const entries = indexEntries({ buffer, url: source.url, contentType: response.headers['content-type'] }, source)
    .filter(item => item.date).map(({ date, title, url }) => ({ day: date, title, url }));
  if (!entries.length) throw new Error('directory_unreadable');
  return entries.sort((a, b) => b.day.localeCompare(a.day)).slice(0, 10);
}

async function latestEntries(source) {
  if (schoolDirectories.includes(source)) return schoolEntries(source);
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
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d{1,30}$/.test(record.id) || typeof title !== 'string' || !title.trim()) continue;
    const article = source.article.replace('{id}', record.id);
    entries.push({ day, title: title.trim().slice(0, 300), url: article });
  }
  if (!entries.length) throw new Error('directory_unreadable');
  return entries.sort((a, b) => b.day.localeCompare(a.day)).slice(0, 10);
}

async function refresh(source, state) {
  try {
    state.entries = await latestEntries(source);
    state.checked = new Date().toISOString();
    state.failures = 0;
    state.next = Date.now() + 180 * MINUTE;
    console.info('[BloomTaxon] Directory refreshed', source.id, state.entries.length, state.entries[0].day);
  } catch (error) {
    state.failures++;
    state.next = Date.now() + Math.min(180, 5 * 2 ** Math.min(state.failures - 1, 6)) * MINUTE;
    console.warn('[BloomTaxon] Directory refresh failed', source.id, error.cause?.code || error.code ||
      (/^http_\d{3}$/.test(error.message) ? error.message : error.name), new Date(state.next).toISOString());
  } finally {
    state.busy = false;
  }
}

function directorySnapshot(sources) {
  const directories = [...sources.filter(source => !schoolDirectories.some(school => school.id === source.id)), ...schoolDirectories];
  return directories.map(source => {
    const state = cache.get(source.id) || { entries: [], checked: null, next: 0, failures: 0 };
    cache.set(source.id, state);
    if (!state.busy && state.next <= Date.now()) {
      state.busy = true;
      void refresh(source, state);
    }
    return { id: source.id, status: state.failures ? 'degraded' : state.checked ? 'ok' : 'pending',
      last_success_at: state.checked, entries: state.entries };
  });
}

module.exports = { directorySnapshot };
