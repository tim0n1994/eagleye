'use strict';

const { getValue, setValue } = require('../db/user-data');
const { getSwitches } = require('../services/runtime-switches');
const { previousDigestDate } = require('./date-contract');
const CONFIG_KEY = 'scheduler_config';
const TICK_MS = 60 * 1000;
const DEFAULTS = { enabled: false, time: '04:00', task: 'pipeline' };
const ENQUEUE_RETRY_MS = 5 * 60 * 1000;
const MAX_ENQUEUE_ATTEMPTS = 3;
const DIGEST_RETRY_MS = [5 * 60000, 30 * 60000];
const WEEK_MS = 7 * 86400000;
const GRAPH_RETRY_MS = [3600000, 6 * 3600000];
const TASK_REQUIRED_SWITCHES = {
  pipeline: ['collect', 'enrich', 'digest'],
  rescore: ['enrich'],
  digest: ['digest'],
};

let _timer = null;
let _firing = false;
let _lastPauseKey = null;

function normalizeConfig(c = {}) {
  return {
    enabled: c.enabled === true,
    time: /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(c.time || '') ? c.time : DEFAULTS.time,
    task: ['rescore', 'digest'].includes(c.task) ? c.task : DEFAULTS.task,
    lastRun: c.lastRun || null,
    last_attempt: c.last_attempt || null,
    attempt_count: Number.isInteger(c.attempt_count) && c.attempt_count >= 0 ? c.attempt_count : 0,
    last_job_id: c.last_job_id || null,
    last_outcome: c.last_outcome || null,
    last_error: c.last_error || null,
  };
}

function nowLocalStamp(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function attemptIsToday(cfg, now) {
  return cfg.last_attempt && nowLocalStamp(new Date(cfg.last_attempt)).slice(0, 10) === nowLocalStamp(now).slice(0, 10);
}

function scheduledTime(cfg, now) {
  const due = new Date(now);
  const [hours, minutes] = cfg.time.split(':').map(Number);
  due.setHours(hours, minutes, 0, 0);
  return due;
}

function nextDue(cfg, now) {
  if (!cfg.enabled) return null;
  const due = scheduledTime(cfg, now);
  const firedToday = cfg.lastRun?.slice(0, 10) === nowLocalStamp(now).slice(0, 10);
  const exhaustedToday = attemptIsToday(cfg, now) && cfg.attempt_count >= MAX_ENQUEUE_ATTEMPTS;
  const uncertainToday = attemptIsToday(cfg, now) && ['enqueueing', 'enqueue_unknown'].includes(cfg.last_outcome);
  if (firedToday || exhaustedToday || uncertainToday) due.setDate(due.getDate() + 1);
  else if (attemptIsToday(cfg, now) && cfg.last_outcome === 'enqueue_failed') {
    return new Date(Math.max(due.getTime(), Date.parse(cfg.last_attempt) + ENQUEUE_RETRY_MS)).toISOString();
  }
  return due.toISOString();
}

// 调度结果对账表：底层 job 到达终态后，调度状态以 job 真实终态为准并持久化。
// 修复重启后 last_outcome 停留在 queued、与 background_jobs 终态分裂的问题
// （对外状态集合：queued / running / completed / failed / cancelled）。
const JOB_STATUS_OUTCOMES = { completed: 'completed', failed: 'failed', cancelled: 'cancelled' };

// Restart recovery creates a compensation job instead of replaying the
// interrupted run. The scheduler's `last_job_id` still names the original
// run, so follow the durable links to the newest job in the chain before
// reporting an outcome. A failed root must not mask a completed resume.
function finalJobInChain(initialId, getJob, findCompensationJob) {
  const seen = new Set();
  let job = getJob(initialId);
  const chain = [];
  while (job && !seen.has(job.id)) {
    seen.add(job.id);
    chain.push({ id: job.id, status: job.status });
    let recovery = null;
    try { recovery = JSON.parse(job.result || '{}')?.recovery || null; } catch { /* legacy result */ }
    const linkedId = recovery?.compensation_job_id;
    const child = linkedId
      ? getJob(linkedId)
      : (typeof findCompensationJob === 'function' ? findCompensationJob(job.id) : null);
    if (!child || seen.has(child.id)) break;
    job = child;
  }
  return { job, chain };
}

// A successful enqueue can still leave yesterday without a digest. Retry
// only that scheduled job, and respect manual rebuilds and cancellations.
function digestRetryAt(cfg, job, now) {
  if (!cfg.enabled || cfg.task !== 'digest' || job?.job_type !== 'build-digest' || job.status !== 'failed'
      || !attemptIsToday(cfg, now) || cfg.lastRun?.slice(0, 10) !== nowLocalStamp(now).slice(0, 10)) return null;
  const delay = DIGEST_RETRY_MS[cfg.attempt_count - 1];
  if (!delay || !job.completed_at) return null;
  const db = require('../db/connection').getDB();
  const day = previousDigestDate(now);
  const retry = db.prepare(`
    SELECT unixepoch(j.completed_at) * 1000 AS finished
    FROM background_jobs j
    WHERE j.id=? AND json_extract(j.params,'$.date')=?
      AND NOT EXISTS (SELECT 1 FROM daily_digests WHERE digest_date=?)
      AND NOT EXISTS (SELECT 1 FROM background_jobs b WHERE b.job_type='build-digest'
        AND b.rowid>j.rowid AND json_extract(b.params,'$.date')=?)
  `).get(job.id, day, day, day);
  return retry?.finished ? new Date(retry.finished + delay).toISOString() : null;
}

function getConfig() {
  const c = normalizeConfig(getValue(CONFIG_KEY) || {});
  if (!_firing && c.last_outcome === 'enqueueing') {
    c.last_outcome = 'enqueue_unknown';
    c.last_error = 'Scheduler enqueue was interrupted. Inspect recent jobs before manually retrying.';
  }
  let lastJobStatus = null;
  let digestRetry = null;
  let effectiveJobId = null;
  let lastJobChain = [];
  if (c.last_job_id) {
    const { getJob, findCompensationJob } = require('./jobs');
    const resolved = finalJobInChain(c.last_job_id, getJob, findCompensationJob);
    const job = resolved.job;
    lastJobChain = resolved.chain;
    effectiveJobId = job?.id || null;
    lastJobStatus = job?.status || null;
    digestRetry = digestRetryAt(c, job, new Date());
    // 对账并写回：只有与底层 job 终态不一致时才持久化，避免仅展示层字段分裂。
    const terminalOutcome = JOB_STATUS_OUTCOMES[job?.status];
    if (terminalOutcome && c.last_outcome !== terminalOutcome) {
      c.last_outcome = terminalOutcome;
      if (job.status === 'failed') c.last_error = job.error || c.last_error || 'Underlying job failed';
      else if (job.status === 'cancelled') c.last_error = 'Underlying job was cancelled';
      else c.last_error = null;
      setValue(CONFIG_KEY, normalizeConfig(c));
    } else if (job?.status === 'running' && c.last_outcome === 'queued') {
      // queued → running 也持久化，保证对外状态与 job 执行态一致。
      c.last_outcome = 'running';
      setValue(CONFIG_KEY, normalizeConfig(c));
    }
  }
  return { ...c, last_job_status: lastJobStatus, effective_job_id: effectiveJobId,
    last_job_chain: lastJobChain,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    digest_retry_at: digestRetry, next_due: digestRetry || nextDue(c, new Date()) };
}

function saveConfig(patch) {
  const next = normalizeConfig({ ...(getValue(CONFIG_KEY) || {}), ...patch });
  setValue(CONFIG_KEY, next);
  return getConfig();
}

function expectedIntervalHours(config = getConfig()) {
  const normalized = normalizeConfig(config);
  // Only the pipeline task fetches sources. Rescore and an inactive scheduler
  // provide no observed source-fetch cadence to infer.
  if (!normalized.enabled || normalized.task !== 'pipeline') return null;
  return 24;
}

function shouldFire(cfg, now = new Date()) {
  if (!cfg.enabled) return false;
  if (cfg.lastRun?.slice(0, 10) === nowLocalStamp(now).slice(0, 10)) {
    return cfg.task === 'digest' && !!cfg.digest_retry_at && now.getTime() >= Date.parse(cfg.digest_retry_at);
  }
  if (now < scheduledTime(cfg, now)) return false;
  if (attemptIsToday(cfg, now)) {
    if (['enqueueing', 'enqueue_unknown'].includes(cfg.last_outcome)) return false;
    if (cfg.attempt_count >= MAX_ENQUEUE_ATTEMPTS) return false;
    if (cfg.last_outcome === 'enqueue_failed' && now.getTime() - Date.parse(cfg.last_attempt) < ENQUEUE_RETRY_MS) return false;
  }
  return true;
}

async function fire(cfg, params, now) {
  const attempt = {
    ...(cfg.digest_retry_at ? { lastRun: null } : {}),
    last_attempt: now.toISOString(),
    attempt_count: attemptIsToday(cfg, now) ? cfg.attempt_count + 1 : 1,
    last_error: null,
    last_job_id: null,
  };
  saveConfig({ ...attempt, last_outcome: 'enqueueing' });
  let id;
  try {
    const { runJob, JOB_TYPES } = require('./jobs');
    const taskType = cfg.task === 'rescore' ? JOB_TYPES.RESCORE_ALL
      : cfg.task === 'digest' ? JOB_TYPES.BUILD_DIGEST : JOB_TYPES.FULL_PIPELINE;
    id = await runJob(taskType, params);
    if (typeof id !== 'string' || !id) throw new Error('Scheduler could not create a background job');
  } catch (err) {
    saveConfig({ ...attempt, last_outcome: 'enqueue_failed', last_error: err.message });
    console.warn(`[scheduler] enqueue failed: ${err.message}`);
    return null;
  }
  saveConfig({ ...attempt, lastRun: nowLocalStamp(now), last_job_id: id, last_outcome: 'queued' });
  return id;
}

// Keep the due date as a stable cycle ID until the job reaches a terminal
// outcome. Recording it in the job insert also covers a restart during enqueue.
function weeklyGraphParams(db, type) {
  const key = `${type}_next_due`;
  const due = getValue(key);
  const now = Date.now();
  if (!due) {
    setValue(key, new Date(now + WEEK_MS).toISOString());
    return null;
  }
  if (Date.parse(due) > now) return null;

  const last = db.prepare(`
    SELECT status, unixepoch(COALESCE(completed_at, started_at, created_at)) * 1000 AS finished,
           json_extract(params, '$.weeklyAttempt') AS attempt
    FROM background_jobs
    WHERE job_type = ? AND (
      json_extract(params, '$.weeklyDue') = ?
      OR (status = 'completed' AND created_at >= datetime(?) AND json_extract(params, '$.date') IS NULL)
    )
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(type, due, due);
  if (!last) return { weeklyDue: due, weeklyAttempt: 1 };
  if (!JOB_STATUS_OUTCOMES[last.status]) return null;
  const retryDelay = GRAPH_RETRY_MS[last.attempt - 1];
  if (last.status === 'failed' && retryDelay) {
    if (now < last.finished + retryDelay) return null;
    return { weeklyDue: due, weeklyAttempt: last.attempt + 1 };
  }
  // Respect explicit cancellation and cap failed rebuilds at three per cycle.
  setValue(key, new Date(now + WEEK_MS).toISOString());
  return null;
}

// Derive the next run from the last durable outcome, including after a restart.
// A full batch yields to the next minute. Only a drained queue waits an hour.
function nextSignalBackfill(db) {
  const last = db.prepare(`
    SELECT status, unixepoch(COALESCE(completed_at, created_at)) * 1000 AS finished,
           json_extract(params, '$.retry') AS retry, json_extract(params, '$.limit') AS batch_size,
           CASE WHEN json_valid(result) THEN json_extract(result, '$.scored') END AS scored
    FROM background_jobs
    WHERE job_type = 'score-signals' AND json_valid(params) AND json_extract(params, '$.backfillRecent') = 1
    ORDER BY rowid DESC LIMIT 1
  `).get();
  const params = { backfillRecent: true, limit: 100 };
  if (!last) return params;
  if (last.status === 'failed') {
    const retry = Math.min(last.retry || 0, 2);
    const delay = [5, 15, 60][retry] * 60000;
    return Date.now() - last.finished >= delay ? { ...params, retry: retry + 1 } : null;
  }
  if (last.status === 'completed' && last.batch_size > 0 && last.scored >= last.batch_size) return params;
  if (Date.now() - last.finished >= 3600000) return params;
  // A translation batch may finish just after an idle scan. Don't wait for
  // another hourly cycle before making those new articles available.
  if (last.status === 'completed' && db.prepare(`
    SELECT 1 FROM (
      SELECT completed_at, result FROM background_jobs
      WHERE job_type = 'translate-backfill' AND status = 'completed' ORDER BY rowid DESC LIMIT 1
    ) WHERE unixepoch(completed_at) * 1000 > ? AND json_valid(result) AND json_extract(result, '$.translated') > 0
  `).get(last.finished)) return params;
  return null;
}

// Due times are durable. A restart resumes overdue collection without replaying
// successful sources; manual full pipelines remain available independently.
async function tickIndependent(cfg) {
  if (!cfg.enabled || process.env.COLLECTION_SCHEDULE_ENABLED !== '1') return;
  const db = require('../db/connection').getDB();
  const { runJob, JOB_TYPES } = require('./jobs');
  const switches = getSwitches();
  const collecting = db.prepare("SELECT 1 FROM background_jobs WHERE status IN ('queued','running') AND job_type IN ('fetch-all','fetch-source','full-pipeline') LIMIT 1").get();
  if (switches.collect && !collecting) {
    const due = db.prepare(`SELECT 1 FROM sources s LEFT JOIN source_collection_state c ON c.slug=s.slug
      WHERE s.is_active=1 AND s.slug != 'x-following'
      AND (c.slug IS NULL OR c.next_due_at <= ?) LIMIT 1`).get(new Date().toISOString());
    if (due) await runJob(JOB_TYPES.FETCH_ALL, { dueOnly: true, skipEnrich: true });
  }
  // Expensive graph aggregation is weekly, independent of both ingestion and
  // the existing incremental KG drainer. Run one idle maintenance task per tick.
  const maintenanceBusy = db.prepare("SELECT 1 FROM background_jobs WHERE status IN ('queued','running') AND job_type IN ('enrich-items','translate-backfill','full-pipeline','build-topic-graph','build-tag-hierarchy','kg-drain') LIMIT 1").get();
  if (switches.graph && !maintenanceBusy) {
    for (const type of [JOB_TYPES.BUILD_TOPIC_GRAPH, JOB_TYPES.BUILD_TAG_HIERARCHY]) {
      const params = weeklyGraphParams(db, type);
      if (!params) continue;
      await runJob(type, params);
      return;
    }
  }
  // Existing enrichment and KG drainers retain their bounded queues. Chinese
  // cards get their own hourly batch and do not compete with an active LLM job.
  const next = getValue('translation_next_due') || '';
  const busy = db.prepare("SELECT 1 FROM background_jobs WHERE status IN ('queued','running') AND job_type IN ('enrich-items','translate-backfill','full-pipeline') LIMIT 1").get();
  if (switches.translate && !busy && next <= new Date().toISOString()) {
    const id = await runJob(JOB_TYPES.TRANSLATE_BACKFILL, { batchSize: 50 });
    if (id) setValue('translation_next_due', new Date(Date.now() + 3600000).toISOString());
    return;
  }
  // The summary backlog can be empty while the personal feed has no scores.
  // Let translation finish first, then fill gaps without another model call.
  if (switches.enrich && process.env.ENABLE_SIGNAL_SCORING !== 'false' && !maintenanceBusy
      && !db.prepare("SELECT 1 FROM background_jobs WHERE status IN ('queued','running') AND job_type IN ('score-signals','rescore-all') LIMIT 1").get()) {
    const params = nextSignalBackfill(db);
    if (params) await runJob(JOB_TYPES.SCORE_SIGNALS, params);
  }
}

async function tick() {
  if (_firing) return;
  try {
    _firing = true;
    const cfg = getConfig();
    await tickIndependent(cfg);
    const now = new Date();
    if (!shouldFire(cfg, now)) return;
    const required = TASK_REQUIRED_SWITCHES[cfg.task] || [];
    const switches = getSwitches();
    const paused = required.filter(key => switches[key] === false);
    if (paused.length > 0) {
      const pauseKey = paused.join(',');
      if (_lastPauseKey !== pauseKey) {
        _lastPauseKey = pauseKey;
        console.warn(`[scheduler] ${cfg.task} skipped: runtime switch paused (${pauseKey})`);
      }
      if (cfg.last_outcome !== 'switch_paused') saveConfig({ last_outcome: 'switch_paused' });
      return;
    }
    _lastPauseKey = null;
    const params = {};
    if (cfg.task === 'digest') {
      const db = require('../db/connection').getDB();
      if (db.prepare("SELECT 1 FROM background_jobs WHERE job_type='build-digest' AND status IN ('queued','running') LIMIT 1").get()) return;
      // The scheduled run belongs to today, but only yesterday's local
      // calendar day has finished collecting. Persist that date for retries.
      params.date = previousDigestDate(now);
      const { getDigestCandidates } = require('./llm-digest');
      if (!getDigestCandidates(db, params.date).length) {
        if (cfg.last_outcome !== 'waiting_for_items') {
          saveConfig({ last_job_id: null, last_outcome: 'waiting_for_items', last_error: null });
          console.info(`[scheduler] Waiting for eligible digest items for ${params.date}`);
        }
        return;
      }
    }
    _firing = true;
    await fire(cfg, params, now);
  } catch (err) {
    console.warn(`[scheduler] tick error: ${err.message}`);
  } finally { _firing = false; }
}

function start() {
  if (_timer) clearInterval(_timer);
  _timer = setInterval(tick, TICK_MS);
  if (_timer.unref) _timer.unref();
  void tick();
}

function stop() {
  if (_timer) clearInterval(_timer);
  _timer = null;
}

module.exports = {
  start,
  stop,
  getConfig,
  saveConfig,
  expectedIntervalHours,
  nowLocalStamp,
  tick,
  shouldFire,
  TICK_MS,
  DEFAULTS,
  CONFIG_KEY,
};
