'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { readSnapshot, present } = require('./radar-reader');
const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true, timeout: 2000 });
db.pragma('query_only = ON');
// Cold scans read million-row indexes. Keep those pages in this process and in
// the shared file mapping instead of rereading them after every worker start.
db.pragma('cache_size = -65536');
db.pragma('mmap_size = 268435456');
const cache = new Map();
const qualityCache = new Map();
// The KG workload is a backlog census over every live item. It moves with the
// two-hourly drainer, so the stats view reuses it for a few minutes.
const WORKLOAD_TTL_MS = 5 * 60000;
let workloadCache = { backend: null, at: 0, data: null };
function readWorkloadCached() {
  const backend = process.env.KG_EMBED_BACKEND || 'hash';
  if (workloadCache.backend !== backend || Date.now() - workloadCache.at >= WORKLOAD_TTL_MS) {
    workloadCache = { backend, at: Date.now(), data: require('./kg-metrics').readWorkload(db) };
  }
  return workloadCache.data;
}
parentPort.on('message', ({ id, query }) => {
  try {
    if (query.view === 'stats' || query.view === 'kg-metrics') {
      const data = db.transaction(() => {
        if (query.view === 'kg-metrics') return require('./kg-metrics').getKGMetrics(db);
        const stats = require('./system-stats').getSystemStats(db, { dbPath: workerData.dbPath });
        try {
          stats.kg_workload = readWorkloadCached();
        } catch (error) {
          console.warn('[kg-workload]', error.message);
          stats.kg_workload = null;
        }
        return stats;
      })();
      data.computed_at = new Date().toISOString();
      parentPort.postMessage({ id, data });
      return;
    }
    if (query.view === 'quality') {
      const key = `quality:${query.industry}:${query.days}`;
      let entry = qualityCache.get(key);
      if (!entry || Date.now()-entry.at>60000) {
        entry = {at:Date.now(),data:db.transaction(() => require('./intelligence-index').quality(db,query))()};
        if (qualityCache.size>=8) qualityCache.delete(qualityCache.keys().next().value);
        qualityCache.set(key,entry);
      }
      parentPort.postMessage({id,data:entry.data});
      return;
    }
    const key = `${query.date}:${query.days}:${query.industry || ''}`;
    let entry = cache.get(key);
    if (!entry || Date.now() - entry.at > 300000) {
      const snapshot = db.transaction(() => readSnapshot(db, query))();
      entry = { at: Date.now(),snapshot };
      cache.delete(key);
      // Bound retained snapshots and their association lists.
      if (cache.size >= 3) cache.delete(cache.keys().next().value);
      cache.set(key,entry);
    }
    parentPort.postMessage({ id,data: present(entry.snapshot,query) });
  } catch (error) {
    parentPort.postMessage({ id,error: error.message,status: error.status || 500 });
  }
});
