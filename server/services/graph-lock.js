'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { getDBPath } = require('../config');

// flock(2) belongs to an open file description. FD 3 in flock and in the
// graph runner is a duplicate of our descriptor. Closing the Node copy (even
// on a crash) cannot drop the lock while the runner still holds its copy.
async function acquireGraphLock(signal) {
  signal?.throwIfAborted();
  // Different release directories may point at one database.
  const lock = process.env.EAGLEYE_HEAVY_LOCK?.trim() || path.join(path.dirname(fs.realpathSync(getDBPath())), 'heavy.lock');
  const seconds = (value, fallback) => Number.isFinite(+value) && +value > 0 ? +value : fallback;
  const wait = seconds(process.env.EAGLEYE_DRAIN_LOCK_WAIT_SECONDS, 30);
  const hold = seconds(process.env.EAGLEYE_DRAIN_LOCK_HOLD_SECONDS, 1800);
  const start = Date.now();
  const fd = fs.openSync(lock, 'a');
  let released = false;
  let timer;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    fs.closeSync(fd);
  };
  try {
    const code = await new Promise((resolve, reject) => {
      const proc = spawn('flock', ['-E', '75', '-w', String(wait), '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd], signal,
      });
      proc.once('error', reject);
      proc.once('close', resolve);
    });
    signal?.throwIfAborted();
    if (code === 75) {
      release();
      return null;
    }
    if (code !== 0) throw new Error('Graph writer lock failed, exit ' + code);
    if (Date.now() - start >= 100) console.warn('[graph-lock] wait_ms', Date.now() - start);
    // A timeout requests cancellation. Only close the lock after work stops.
    const timeout = new AbortController();
    timer = setTimeout(() => timeout.abort(new Error('Graph writer time limit exceeded')), hold * 1000);
    timer.unref();
    release.signal = timeout.signal;
    release.fd = fd;
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function lockSignal(release, signal) {
  if (!release.signal) return signal;
  return signal ? AbortSignal.any([signal, release.signal]) : release.signal;
}

async function withGraphLock(signal, work) {
  if (process.platform !== 'linux' && !process.env.EAGLEYE_HEAVY_LOCK) return work(signal);
  const release = await acquireGraphLock(signal);
  if (!release) throw new Error('Graph writer lock busy');
  try {
    const active = lockSignal(release, signal);
    active.throwIfAborted();
    const result = await work(active, release.fd);
    active.throwIfAborted();
    return result;
  } finally {
    release();
  }
}

module.exports = { acquireGraphLock, lockSignal, withGraphLock };
