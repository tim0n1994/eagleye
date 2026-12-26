'use strict';

const MINUTE = 60000;
const MAX_BYTES = 512 * 1024;
const cache = new Map();

async function latestEntries(source) {
  const url = new URL(source.endpoint);
  const params = new URLSearchParams(source.parameters);
  const options = { method: source.method, redirect: 'error', signal: AbortSignal.timeout(10000) };
  if (source.method === 'GET') url.search = params.toString();
  else options.body = params;
  const response = await fetch(url, options);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('http_' + response.status);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('response_too_large');
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const notices = source.id === 'csia-notices';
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
    console.warn('[BloomTaxon] Directory refresh failed', source.id, error.name, new Date(state.next).toISOString());
  } finally {
    state.busy = false;
  }
}

function directorySnapshot(sources) {
  return sources.map(source => {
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
