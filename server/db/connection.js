'use strict';

const { getDBPath } = require('../config');

let db = null;
const counters = new Map();
let lastCheckpoint = null;

function busyTimeoutMs() {
  const raw = (process.env.EAGLEYE_SQLITE_BUSY_TIMEOUT_MS || '').trim();
  const n = Number(raw);
  return /^\d+$/.test(raw) && n >= 1 && n <= 30000 ? n : 5000;
}

// All connections here are business writers. Read-only workers and the
// independent MCP audit database have separate connection contracts.
function openWriter(dbPath, { fileMustExist = true } = {}) {
  const Database = require('better-sqlite3');
  const writer = new Database(dbPath, { fileMustExist, timeout: busyTimeoutMs() });
  try {
    writer.pragma('journal_mode = WAL');
    writer.pragma('foreign_keys = ON');
    writer.pragma('journal_size_limit = 67108864');
    return writer;
  } catch (error) {
    writer.close();
    throw error;
  }
}

function getDB() {
  if (db) return db;
  try {
    db = openWriter(getDBPath(), { fileMustExist: false });
    return db;
  } catch (error) {
    console.error('Failed to initialize SQLite:', error.message);
    return null;
  }
}

// Time BEGIN separately from work + COMMIT. This records contention without
// adding writes to the database being measured or replaying any side effects.
function writeTransaction(writer, label, work) {
  if (writer.inTransaction) return writer.transaction(work)();
  let acquired;
  let failure;
  const tx = writer.transaction(() => {
    acquired = performance.now();
    return work();
  });
  const start = performance.now();
  try {
    return tx.immediate();
  } catch (error) {
    failure = error.code || 'error';
    throw error;
  } finally {
    const end = performance.now();
    const wait = Math.round((acquired ?? end) - start);
    const held = acquired === undefined ? 0 : Math.round(end - acquired);
    const stats = counters.get(label) || { attempts: 0, busy: 0, errors: 0, max_wait_ms: 0, max_transaction_ms: 0 };
    stats.attempts++;
    if (failure) stats.errors++;
    if (/^SQLITE_(BUSY|LOCKED)/.test(failure)) stats.busy++;
    stats.max_wait_ms = Math.max(stats.max_wait_ms, wait);
    stats.max_transaction_ms = Math.max(stats.max_transaction_ms, held);
    counters.set(label, stats);
    if (wait >= 100 || held >= 500 || failure) {
      console.warn('[sqlite-write]', { label, wait_ms: wait, transaction_ms: held, failure });
    }
  }
}

function recordCheckpoint(details) {
  lastCheckpoint = { ...details, at: new Date().toISOString() };
}

function writerStatus() {
  return {
    scope: 'current_process', busy_timeout_ms: busyTimeoutMs(), transactions: Object.fromEntries(counters),
    last_checkpoint: lastCheckpoint,
  };
}

function closeDB() {
  if (db) {
    db.close();
    db = null;
    counters.clear();
    lastCheckpoint = null;
  }
}

module.exports = { getDB, closeDB, openWriter, writeTransaction, recordCheckpoint, writerStatus };
