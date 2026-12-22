'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { getDBPath } = require('../config');
// A cold graph scan must not occupy the dashboard queue or reset its deadline.
function createReader(READ_TIMEOUT_MS) {
  let worker = null;
  let sequence = 0;
  let activeId = null;
  let retiring = false;
  const pending = new Map();
  const flights = new Map();
  // Keep completed responses on the HTTP thread: a synchronous worker refresh
  // must not make readers wait behind it, even when the worker snapshot expired.
  const responses = new Map();
  const MAX_RESPONSES = 48;
  const MAX_STALE_MS = 10 * 60000;
  function cacheTTL(query) { return ['stats', 'quality'].includes(query.view) ? 60000 : 300000; }
  function failure(message,status = 503) { return Object.assign(new Error(message),{status}); }
  function retireWorker() {
    const old = worker;
    worker = null;
    if (!old) return;
    retiring = true;
    old.terminate().catch(() => {}).finally(() => {
      retiring = false;
      dispatch();
    });
  }
  function stop(error) {
    activeId = null;
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(error); }
    pending.clear();
    retireWorker();
  }
  function ensureWorker() {
    if (worker) return worker;
    const next = new Worker(path.join(__dirname,'radar-worker.js'),{ workerData: { dbPath: getDBPath() } });
    worker = next;
    next.on('message',message => {
      if (worker !== next || activeId !== message.id) return;
      const task = pending.get(message.id);
      activeId = null;
      pending.delete(message.id);
      clearTimeout(task.timer);
      next.unref();
      if (message.error) task.reject(failure(message.error,message.status));
      else task.resolve(message.data);
      dispatch();
    });
    function onFailure(error) {
      if (worker !== next) return;
      const task = pending.get(activeId);
      if (task) {
        pending.delete(activeId);
        clearTimeout(task.timer);
        task.reject(error);
      }
      activeId = null;
      retireWorker();
    }
    next.on('error',onFailure);
    next.on('exit',code => onFailure(failure(`Radar reader exited (${code})`)));
    next.unref();
    return next;
  }
  function expire(id) {
    const task = pending.get(id);
    if (!task) return;
    clearTimeout(task.timer);
    pending.delete(id);
    const now = Date.now();
    console.warn('[analytics timeout]', {
      view: task.query.view,
      queued_ms: (task.startedAt ?? now) - task.enqueuedAt,
      running_ms: task.startedAt === undefined ? 0 : now - task.startedAt,
    });
    task.reject(failure('Reader timed out; please retry'));
    if (activeId === id) {
      activeId = null;
      retireWorker();
    }
  }
  function dispatch() {
    if (activeId !== null || retiring) return;
    for (const [id, task] of pending) {
      if (Date.now() - task.enqueuedAt >= READ_TIMEOUT_MS) {
        expire(id);
        continue;
      }
      try {
        const reader = ensureWorker();
        reader.ref();
        activeId = id;
        task.startedAt = Date.now();
        reader.postMessage({ id, query: task.query });
        return;
      } catch (error) {
        pending.delete(id);
        clearTimeout(task.timer);
        task.reject(error);
        activeId = null;
        if (worker) worker.unref();
      }
    }
  }
  function refresh(query, key) {
    // Subscription list is part of the key; private responses never share a key
    // across differing interests. Nothing private is cached in the worker.
    if (flights.has(key)) return flights.get(key);
    if (pending.size >= 12) return Promise.reject(failure('Reader busy; please retry shortly',429));
    const promise = new Promise((resolve,reject) => {
      const id = ++sequence;
      const enqueuedAt = Date.now();
      const timer = setTimeout(() => expire(id), READ_TIMEOUT_MS);
      pending.set(id,{ resolve, reject, timer, query, enqueuedAt });
      dispatch();
    }).then(data => {
      if (query.view !== 'following') {
        responses.delete(key);
        if (responses.size >= MAX_RESPONSES) responses.delete(responses.keys().next().value);
        const generated = Date.parse(data.computed_at || data.meta?.generated_at || '');
        responses.set(key, { data, at: Number.isFinite(generated) ? generated : Date.now(), retryAt: 0 });
      }
      return data;
    }).finally(() => flights.delete(key));
    flights.set(key,promise);
    return promise;
  }
  function read(query, refreshAfterMs = cacheTTL(query)) {
    const key = JSON.stringify(query);
    const entry = responses.get(key);
    // Recent KG runs are used to check cancellations. Never serve a stale
    // success on refresh failure, or let a dashboard cache drive scheduling.
    const maxAge = query.view === 'kg-metrics' ? 5000 : MAX_STALE_MS;
    if (entry && Date.now() - entry.at < maxAge) {
      responses.delete(key);
      responses.set(key, entry);
      if (Date.now() - entry.at >= refreshAfterMs && Date.now() >= entry.retryAt) {
        entry.retryAt = Date.now() + 15000;
        refresh(query, key).catch(error => console.warn('[analytics refresh]', error.message));
      }
      return Promise.resolve(entry.data);
    }
    return refresh(query, key);
  }
  function close() {
    responses.clear();
    stop(failure('Server stopping'));
  }
  return { read, close };
}

const radar = createReader(20000);
const graph = createReader(60000);
let warmTimer = null;
function readRadar(query, refreshAfterMs) {
  return (query.view === 'kg-metrics' ? graph : radar).read(query, refreshAfterMs);
}
function startRadar() {
  if (warmTimer) return;
  let discover = true;
  const warm = () => {
    const query = discover
      ? { date: require('./date-contract').todayDigestDate(), days: 7, offset: 0, view: 'discover', topic: '', entity: '', industry: '', kind: 'entity', sort: 'recent' }
      : { view: 'stats' };
    discover = !discover;
    readRadar(query, 5 * 60000).catch(error => console.warn('[analytics warmup]', error.message));
  };
  warmTimer = setInterval(warm, 30000);
  warmTimer.unref();
  warm();
}
function stopRadar() {
  clearInterval(warmTimer);
  warmTimer = null;
  radar.close();
  graph.close();
}
module.exports = { readRadar, startRadar, stopRadar };
