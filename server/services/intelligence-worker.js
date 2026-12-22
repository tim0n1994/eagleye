'use strict';
const { workerData } = require('node:worker_threads');
const { openWriter } = require('../db/connection');
const { drainBatch } = require('./intelligence-index');
const db = openWriter(workerData.dbPath);
function tick() {
  let count = 0;
  try { count = drainBatch(db, 200); }
  catch (error) { console.warn('[intelligence-index]', error.message); }
  // Yield between bounded transactions; never occupy the HTTP event loop.
  setTimeout(tick, count ? 100 : 5000);
}
tick();
