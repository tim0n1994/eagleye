'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const journals = new WeakMap();

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function journalFor(db) {
  if (journals.has(db)) return journals.get(db);
  // SQLite resolves relative paths and symlinks on the open connection.
  const filename = db.pragma('database_list').find(row => row.name === 'main')?.file;
  if (!filename) return null;
  const root = path.resolve(__dirname, '../..');
  const top = path.relative(root, filename).split(path.sep)[0];
  const dir = ['js', 'css', 'icons'].includes(top)
    ? path.join(root, '.' + hash(filename) + '.pending') : filename + '.pending';
  const fileFor = (id, owner, epoch) => path.join(dir, hash(JSON.stringify([id, owner, epoch])) + '.json');

  function checkDirectory() {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('Job outcome directory must be private and owned by the service user');
    }
    return true;
  }

  function put(record) {
    if (!checkDirectory()) {
      fs.mkdirSync(dir, { mode: 0o700, recursive: true });
      checkDirectory();
      syncDirectory(path.dirname(dir));
    }
    const file = fileFor(record.jobId, record.owner, record.epoch);
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      syncDirectory(dir);
    } finally { fs.rmSync(tmp, { force: true }); }
    console.warn('[job-outcome] queued', record.jobId, record.epoch);
    return file;
  }

  function remove(file) {
    try { fs.unlinkSync(file); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  function replay() {
    if (!checkDirectory()) return;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      const r = JSON.parse(raw);
      if (!['completed', 'failed'].includes(r.status) || !Number.isSafeInteger(r.epoch) || !r.owner ||
          file !== fileFor(r.jobId, r.owner, r.epoch)) throw new Error('Invalid pending job outcome: ' + name);
      // One autocommit statement fences replay even if two processes found the file.
      const { changes } = db.prepare(`UPDATE background_jobs SET status = ?, completed_at = datetime('now'),
        result = COALESCE(?, result), error = COALESCE(?, error)
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_epoch = ?`)
        .run(r.status, r.result, r.error, r.jobId, r.owner, r.epoch);
      remove(file);
      console.info('[job-outcome]', changes ? 'replayed' : 'discarded (terminal, missing or lease transferred)', r.jobId, r.epoch);
    }
  }

  const timer = setInterval(() => {
    if (!db.open) return clearInterval(timer);
    try { replay(); } catch (error) { console.error('[job-outcome] replay deferred', error.message); }
  }, 30000);
  timer.unref();
  const journal = { put, remove, replay, has: job => fs.existsSync(fileFor(job.id, job.lease_owner, job.lease_epoch)) };
  journals.set(db, journal);
  return journal;
}

module.exports = { journalFor };
