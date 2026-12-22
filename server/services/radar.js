'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { getDBPath } = require('../config');
// A cold graph scan must not occupy the dashboard queue or reset its deadline.
function createReader(READ_TIMEOUT_MS) {
  // A speculative warmup that runs this long while a reader waits is abandoned.
  const PREEMPT_WARMUP_MS = 5000;
  const HANG_AFTER_MS = READ_TIMEOUT_MS * 3;
  let worker = null;
  let sequence = 0;
  let activeId = null;
  let retiring = false;
  let preemptTimer = null;
  const pending = new Map();
  const flights = new Map();
  const flightTasks = new Map();
  // Keep completed responses on the HTTP thread: a synchronous worker refresh
  // must not make readers wait behind it, even when the worker snapshot expired.
  const responses = new Map();
  const MAX_RESPONSES = 48;
  const MAX_STALE_MS = 10 * 60000;
  function cacheTTL(query) { return ['stats', 'quality', 'kg-metrics'].includes(query.view) ? 60000 : 300000; }
  function maxAge(query) { return query.view === 'kg-metrics' ? 5 * 60000 : MAX_STALE_MS; }
  function failure(message,status = 503) { return Object.assign(new Error(message),{status}); }
  function remember(key, query, data) {
    // Subscription list is part of the key; private responses never share a key
    // across differing interests. Nothing private is cached in the worker.
    if (query.view === 'following') return;
    responses.delete(key);
    if (responses.size >= MAX_RESPONSES) responses.delete(responses.keys().next().value);
    const generated = Date.parse(data.computed_at || data.meta?.generated_at || '');
    responses.set(key, { data, at: Number.isFinite(generated) ? generated : Date.now(), retryAt: 0 });
  }
  function drop(id) {
    const task = pending.get(id);
    if (!task) return null;
    clearTimeout(task.timer);
    clearTimeout(task.hardTimer);
    pending.delete(id);
    return task;
  }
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
    clearTimeout(preemptTimer);
    preemptTimer = null;
    for (const id of [...pending.keys()]) drop(id).reject(error);
    retireWorker();
  }
  function ensureWorker() {
    if (worker) return worker;
    const next = new Worker(path.join(__dirname,'radar-worker.js'),{ workerData: { dbPath: getDBPath() } });
    worker = next;
    next.on('message',message => {
      if (worker !== next || activeId !== message.id) return;
      const task = drop(message.id);
      activeId = null;
      next.unref();
      if (message.error) task.reject(failure(message.error,message.status));
      else {
        // A reader that gave up still pays for the next one.
        if (task.expired) remember(task.key, task.query, message.data);
        task.resolve(message.data);
      }
      dispatch();
    });
    function onFailure(error) {
      if (worker !== next) return;
      const id = activeId;
      activeId = null;
      const task = id === null ? null : drop(id);
      if (task && !task.expired) task.reject(error);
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
    const now = Date.now();
    console.warn('[analytics timeout]', {
      view: task.query.view,
      queued_ms: (task.startedAt ?? now) - task.enqueuedAt,
      running_ms: task.startedAt === null ? 0 : now - task.startedAt,
    });
    task.reject(failure('Reader timed out; please retry'));
    // A worker that is still computing keeps its pages and its result. The next
    // reader gets that result instead of starting cold behind a fresh worker.
    if (task.startedAt === null) drop(id);
    else task.expired = true;
  }
  function hang(id) {
    const task = pending.get(id);
    if (!task || activeId !== id) return;
    console.warn('[analytics reader hung]', { view: task.query.view, running_ms: Date.now() - task.startedAt });
    drop(id);
    if (!task.expired) task.reject(failure('Reader timed out; please retry'));
    activeId = null;
    retireWorker();
  }
  function readerWaiting() {
    for (const task of pending.values()) if (!task.low && !task.expired) return true;
    return false;
  }
  function dispatch() {
    if (retiring) return;
    if (activeId !== null) {
      // A speculative warmup must not hold a real reader once it runs long.
      const active = pending.get(activeId);
      if (active?.low && readerWaiting()) {
        const running = Date.now() - active.startedAt;
        if (running >= PREEMPT_WARMUP_MS) {
          console.warn('[analytics warmup preempted]', { view: active.query.view, running_ms: running });
          drop(activeId);
          activeId = null;
          active.reject(failure('Reader timed out; please retry'));
          retireWorker();
          return;
        }
        if (!preemptTimer) preemptTimer = setTimeout(() => { preemptTimer = null; dispatch(); }, PREEMPT_WARMUP_MS - running);
      }
      return;
    }
    let chosen = null;
    for (const [id, task] of pending) {
      if (task.expired) continue;
      if (Date.now() - task.enqueuedAt >= READ_TIMEOUT_MS) {
        expire(id);
        continue;
      }
      // The worker may have answered a reader that gave up while this one waited.
      const entry = responses.get(task.key);
      if (entry && Date.now() - entry.at < maxAge(task.query)) {
        drop(id);
        task.resolve(entry.data);
        continue;
      }
      if (task.low) { chosen = chosen || [id, task]; continue; }
      chosen = [id, task];
      break;
    }
    if (!chosen) return;
    const [id, task] = chosen;
    try {
      const reader = ensureWorker();
      reader.ref();
      activeId = id;
      task.startedAt = Date.now();
      task.hardTimer = setTimeout(() => hang(id), HANG_AFTER_MS);
      reader.postMessage({ id, query: task.query });
    } catch (error) {
      drop(id);
      task.reject(error);
      activeId = null;
      if (worker) worker.unref();
    }
  }
  function refresh(query, key, low) {
    // Subscription list is part of the key; private responses never share a key
    // across differing interests. Nothing private is cached in the worker.
    const running = flights.get(key);
    if (running) {
      // A real reader joining a speculative warmup raises its priority.
      const task = pending.get(flightTasks.get(key));
      if (task && !low) task.low = false;
      return running;
    }
    if (pending.size >= 12) return Promise.reject(failure('Reader busy; please retry shortly',429));
    const promise = new Promise((resolve,reject) => {
      const id = ++sequence;
      const enqueuedAt = Date.now();
      const timer = setTimeout(() => expire(id), READ_TIMEOUT_MS);
      pending.set(id,{ resolve, reject, timer, query, key, enqueuedAt, startedAt: null, expired: false, low });
      flightTasks.set(key, id);
      dispatch();
    }).then(data => {
      remember(key, query, data);
      return data;
    }).finally(() => { flights.delete(key); flightTasks.delete(key); });
    flights.set(key,promise);
    return promise;
  }
  function read(query, refreshAfterMs = cacheTTL(query), low = false) {
    const key = JSON.stringify(query);
    const entry = responses.get(key);
    // KG metrics are a dashboard read: the last snapshot is served while it is
    // refreshed. Nothing schedules from recent_runs (the drainer reads the
    // workload file itself), so a stale success cannot drive any work.
    if (entry && Date.now() - entry.at < maxAge(query)) {
      responses.delete(key);
      responses.set(key, entry);
      if (Date.now() - entry.at >= refreshAfterMs && Date.now() >= entry.retryAt) {
        entry.retryAt = Date.now() + 15000;
        refresh(query, key, true).catch(error => console.warn('[analytics refresh]', error.message));
      }
      return Promise.resolve(entry.data);
    }
    return refresh(query, key, low);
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
function readRadar(query, refreshAfterMs, low = false) {
  return (query.view === 'kg-metrics' ? graph : radar).read(query, refreshAfterMs, low);
}
function startRadar() {
  if (warmTimer) return;
  // Warmups are speculative: a host under load makes each one time out, so
  // back off and leave the reader to real traffic for a while.
  let blockedUntil = 0;
  const warm = (query, label) => readRadar(query, 5 * 60000, true).catch(error => {
    blockedUntil = Date.now() + 5 * 60000;
    console.warn('[analytics warmup]', label, error.message);
  });
  // Cold views cost seconds. Warm KG metrics once on their own reader, then
  // keep discover and stats fresh on the 30 s tick (each refreshes every 5 min).
  warm({ view: 'kg-metrics' }, 'kg-metrics');
  let discover = true;
  const tick = () => {
    if (Date.now() < blockedUntil) return;
    const query = discover
      ? { date: require('./date-contract').todayDigestDate(), days: 7, offset: 0, view: 'discover', topic: '', entity: '', industry: '', kind: 'entity', sort: 'recent' }
      : { view: 'stats' };
    discover = !discover;
    warm(query, query.view);
  };
  warmTimer = setInterval(tick, 30000);
  warmTimer.unref();
  tick();
}
function stopRadar() {
  clearInterval(warmTimer);
  warmTimer = null;
  radar.close();
  graph.close();
}
module.exports = { readRadar, startRadar, stopRadar };
