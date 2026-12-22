const { spawn } = require('child_process');
const path = require('path');
const { getDBPath } = require('../config');

const KG_PROJECT_DIR = path.resolve(__dirname, '..', '..', 'kg-worker');
const ownedWorkers = new Set();
let stopping = false;

function terminateWorker(proc) {
  if (!Number.isInteger(proc.pid) || proc.pid <= 0) return false;
  if (process.platform === 'win32') return proc.kill('SIGTERM');
  // uv and its Python child belong to the same detached process group.
  process.kill(-proc.pid, 'SIGTERM');
  return true;
}

/** @returns {{ stopped: number, errors: Error[] }} */
function stopKGWorkers() {
  stopping = true;
  let stopped = 0;
  const errors = [];
  for (const proc of ownedWorkers) {
    try {
      if (terminateWorker(proc)) stopped += 1;
    } catch (error) {
      if (error.code !== 'ESRCH') errors.push(error);
    }
  }
  return { stopped, errors };
}

function tail(text, length = 2000) {
  return String(text || '').slice(-length);
}

function parseKGOutput(stdout, stderr) {
  // The Python CLI emits pretty-printed JSON for a completed stage.
  const lastObject = stdout.lastIndexOf('\n{');
  try { return JSON.parse(stdout.slice(lastObject + 1)); } catch { /* progress-only output */ }
  const lines = String(stdout || '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // Progress output may contain several JSON lines; the final parseable line is the result.
    }
  }
  return { stdout: tail(stdout), stderr: tail(stderr) };
}

// SIGTERM bypasses Python's finish_run. Reconcile after close, without
// modifying a completed stage or a concurrent standalone CLI invocation.
function finishInterruptedRuns(jobId, cancelled) {
  if (!jobId) return;
  try {
    require('../db/connection').getDB().prepare(`
      UPDATE kg_extraction_runs
      SET status = ?, completed_at = datetime('now'), error = ?
      WHERE status = 'running' AND json_valid(params) AND json_extract(params, '$.job_id') = ?
    `).run(cancelled ? 'cancelled' : 'failed', cancelled ? 'Job cancelled by user' : 'Graph worker interrupted', jobId);
  } catch (error) {
    console.warn('[kg] Could not reconcile interrupted runs for', jobId, error.message);
  }
}

function runKGCommand(args, timeoutMs = 300000, { jobId, signal, isCancelled, lockFd } = {}) {
  return new Promise((resolve, reject) => {
    if (stopping) {
      reject(new Error('KG workers are shutting down'));
      return;
    }
    signal?.throwIfAborted();
    if (isCancelled?.()) throw new Error('Job cancelled by user');
    const argv = ['run', '--project', KG_PROJECT_DIR, 'eagleye-kg', '--db', getDBPath(), ...args];
    const locked = Number.isInteger(lockFd);
    // The shell keeps FD 3 while waiting even if uv closes inherited FDs.
    // Forward arguments positionally, never interpolate worker input.
    const proc = spawn(locked ? 'sh' : 'uv', locked ? ['-c', 'uv "$@"; exit $?', 'kg-runner', ...argv] : argv, {
      stdio: locked ? ['ignore', 'pipe', 'pipe', lockFd] : ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, EAGLEYE_KG_JOB_ID: jobId },
      timeout: locked ? undefined : timeoutMs,
      detached: process.platform !== 'win32',
    });
    ownedWorkers.add(proc);

    // The HTTP process can cancel a timer-owned job via SQLite. Recheck before
    // every spawn and during long commands. Keep heavy.lock until child close.
    let cancelled = false;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try {
        terminateWorker(proc);
      } catch (error) {
        if (error.code !== 'ESRCH') console.warn('[kg] Could not stop cancelled worker:', error.message);
      }
    };
    // A spawn timeout kills only the immediate process. Stop the whole
    // detached group when the stage is running under the lock guard.
    let timedOut = false;
    const deadline = locked && setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
    if (deadline) deadline.unref();
    signal?.addEventListener('abort', cancel, { once: true });
    const poll = isCancelled && setInterval(() => {
      if (cancelled) return;
      try {
        if (isCancelled()) cancel();
      } catch (error) {
        console.warn('[kg] Cancellation check failed:', error.message);
      }
    }, 1000);
    poll?.unref();
    const cleanup = () => {
      if (poll) clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      ownedWorkers.delete(proc);
    };

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);

    proc.on('close', code => {
      cleanup();
      if (cancelled) {
        let byUser = !timedOut && !isCancelled;
        try { if (isCancelled) byUser = isCancelled(); } catch { /* retain cancellation */ }
        finishInterruptedRuns(jobId, byUser);
        reject(signal?.reason || new Error(timedOut ? 'Graph stage timed out' : 'Job cancelled by user'));
      } else if (code === 0) {
        resolve(parseKGOutput(stdout, stderr));
      } else {
        reject(new Error(`KG worker exit ${code}: ${tail(stderr, 2500) || tail(stdout, 2500)}`));
      }
    });

    proc.on('error', error => {
      if (!proc.pid) cleanup();
      reject(error);
    });
  });
}

// The optional trailing options object carries EAGLEYE_R3_DRAINER drain
// parameters through to the Python CLI without touching the default
// signatures: { order } → --order newest-first/oldest-first (积压最新优先 +
// 旧积压空闲补齐), { pending } → bare --pending (topics only — the converging
// selection predicate). Bare calls and runKGFullPipeline add no new flags:
// switch OFF stays byte-identical to today.
async function runKGExtract(sources = null, limit = 200, options = {}) {
  const args = ['extract', '--limit', String(limit)];
  if (options.order) args.push('--order', options.order);
  if (sources) args.push('--sources', Array.isArray(sources) ? sources.join(',') : sources);
  return runKGCommand(args, 300000, options);
}

async function runKGEmbed(sources = null, limit = 500, batchSize = 64, options = {}) {
  const backend = process.env.KG_EMBED_BACKEND || 'hash';
  const args = ['embed', '--limit', String(limit), '--batch-size', String(batchSize), '--backend', backend];
  if (options.order) args.push('--order', options.order);
  if (sources) args.push('--sources', Array.isArray(sources) ? sources.join(',') : sources);
  return runKGCommand(args, 600000, options);
}

async function runKGTopics(sources = null, limit = 1000, minItems = 5, options = {}) {
  const args = ['topics', '--limit', String(limit), '--min-items', String(minItems)];
  if (options.order) args.push('--order', options.order);
  if (options.pending) args.push('--pending');
  if (sources) args.push('--sources', Array.isArray(sources) ? sources.join(',') : sources);
  return runKGCommand(args, 600000, options);
}

async function runKGFullPipeline(sources = null, { jobId, signal, isCancelled } = {}) {
  const execute = (active, lockFd) => runStages(sources, { jobId, signal: active, isCancelled, lockFd });
  return jobId ? require('./graph-lock').withGraphLock(signal, execute) : execute(signal);
}

async function runStages(sources, options) {
  const results = {};

  const ext = await runKGExtract(sources, 200, options);
  results.extract = ext;

  const emb = await runKGEmbed(sources, 500, 64, options);
  results.embed = emb;

  const top = await runKGTopics(sources, 1000, 5, options);
  results.topics = top;

  return results;
}

module.exports = { runKGExtract, runKGEmbed, runKGTopics, runKGFullPipeline, stopKGWorkers };
