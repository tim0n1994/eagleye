#!/usr/bin/env node
/**
 * R3 convergence drainer — 2h fire script (EAGLEYE_R3_DRAINER).
 *
 * Repo-side half of the 3b98144 enrich-drainer three-piece pattern: this
 * script + a systemd user unit + a 2h timer (see
 * scripts/systemd/argus-eagleye-kg-drain.{service,timer}). The script is
 * the timer's entry point: it probes the convergence backlog read-only and
 * fires the kg-drain singleton job through the job system (runJob) — the
 * job never writes the DB from here directly.
 *
 * Thin and side-effect-free at import: real dependencies (backlog probe,
 * job fire) are lazy-wired inside main() and injectable for tests.
 *
 * Switch OFF → { skipped: 'disabled' }: the timer keeps running but nothing
 * is probed or fired — identical to today's no-drainer behavior. Every skip
 * path resolves (exit 0): a skipped drain cycle is not an error.
 */
'use strict';

// Fire floor copied from the enrich drainer (backlog < 200 → skip).
const FIRE_THRESHOLD = 200;

// Keep the legacy window flag in job parameters. Actual ordering and caps
// are governed by the observed backlog and load in kg-drainer.js.
const DEFAULT_IDLE_WINDOW = '00:30-05:30';

function isDrainerEnabled() {
  const raw = String(process.env.EAGLEYE_R3_DRAINER ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

function parseClock(value, fallback) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return fallback;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : fallback;
}

function inIdleWindow(date, windowSpec = process.env.EAGLEYE_KG_DRAIN_IDLE_WINDOW || DEFAULT_IDLE_WINDOW) {
  const [startRaw, endRaw] = String(windowSpec).split('-');
  const start = parseClock(startRaw, 30); // 00:30
  const end = parseClock(endRaw, 330); // 05:30
  const minutes = date.getHours() * 60 + date.getMinutes();
  return minutes >= start && minutes < end;
}

/**
 * Count the union of missing KG products once per eligible item, using
 * the same read-only query and model policy as the worker and status API.
 */
function defaultWorkload() {
  const work = require('../server/services/kg-metrics').readWorkloadFile();
  return {
    backend: work.backend, pending: work.pending, missing_features: work.missing_features,
    missing_topics: work.missing_topics, missing_embeddings: work.missing_embeddings,
    computed_at: new Date().toISOString(),
  };
}

/** Goes through the job system so the drain is visible, cancellable and
 *  singleton-protected like every other job. */
async function defaultFireDrainJob(params) {
  const { runJob, JOB_TYPES } = require('../server/services/jobs');
  // This timer runs in a separate process from the weekly graph scheduler.
  const { getDB } = require('../server/db/connection');
  const building = getDB().prepare(`
    SELECT 1 FROM background_jobs WHERE job_type = ?
      AND ((status = 'queued' AND created_at >= datetime('now', '-15 minutes'))
        OR (status = 'running' AND COALESCE(datetime(lease_expiry),
          datetime(started_at, '+15 minutes')) > datetime('now')))
    LIMIT 1
  `).get(JOB_TYPES.BUILD_TOPIC_GRAPH);
  if (building) return { skipped: 'topic-graph-active' };
  const jobId = await runJob(JOB_TYPES.KG_DRAIN, params);
  if (!jobId) throw new Error('kg-drain job intake unavailable, check the pause switch and SQLite writer logs');
  return { job_id: jobId };
}

async function main(deps = {}) {
  if (!isDrainerEnabled()) return { skipped: 'disabled' };
  const {
    countBacklog, fireDrainJob,
    now = () => new Date(),
  } = deps;
  const sample = countBacklog ? null : defaultWorkload();
  const backlog = countBacklog ? await countBacklog() : sample.pending;
  if (!Number.isFinite(backlog) || backlog < FIRE_THRESHOLD) {
    return { skipped: 'backlog-below-threshold', backlog };
  }
  const idleWindow = inIdleWindow(now());
  // This process runs the job immediately. Pass only totals to reuse the
  // exact threshold sample when selecting the lane, without a second scan.
  const result = fireDrainJob ? await fireDrainJob({ idleWindow })
    : await defaultFireDrainJob({ idleWindow, workload: sample });
  return result.skipped ? result : { fired: true, job_id: result.job_id };
}

async function cli() {
  // Match server.js configuration while preserving explicit timer overrides.
  if (isDrainerEnabled()) require('dotenv').config({ quiet: true });
  const result = await main();
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  cli().catch(error => {
    console.error(`kg-drain failed: ${error?.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = { main, isDrainerEnabled, inIdleWindow, FIRE_THRESHOLD };
