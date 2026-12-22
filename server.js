'use strict';

// node server.js [port] — configure the process before loading HTTP domains.
require('dotenv').config();
const http = require('node:http');
const fs = require('node:fs');
const { DEFAULT_APP_PORT, parsePort, getDBPath, isPublishingPreview } = require('./server/config');
const { getDB, closeDB } = require('./server/db/connection');
const { runMigrations } = require('./server/db/migrate');

const PORT = parsePort(process.argv[2] || process.env.PORT, DEFAULT_APP_PORT);
const PUBLISHING_PREVIEW = isPublishingPreview();
if (PUBLISHING_PREVIEW && (!process.env.EAGLEYE_DB_PATH?.trim() || !fs.statSync(getDBPath(), { throwIfNoEntry: false })?.isFile())) {
  throw new Error('Publishing preview requires EAGLEYE_DB_PATH pointing to an existing isolated snapshot.');
}

const { createRequestHandler } = require('./server/http/handler');
const { sendError } = require('./server/routes/_shared');
const handleRequest = createRequestHandler(PORT);
let ready = false;
const server = http.createServer((req, res) => {
  if (!ready) return sendError(res, 503, 'Server is starting or stopping');
  return handleRequest(req, res);
});

// Graceful error handling: EADDRINUSE used to crash-loop the server (each
// restart hit the still-listening old process, producing the EADDRINUSE storm
// seen in server.log). Now we log clearly and exit so the supervisor can retry
// cleanly, instead of crash-looping into the same port.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ❌ Port ${PORT} is already in use. Another Eagleye instance may be running.`);
    console.error('     Kill it (lsof -ti tcp:' + PORT + ' | xargs kill) or use a different port.\n');
    process.exit(1);
  }
  console.error('Server error:', err.message);
});

// Catch unhandled rejections so a single failed async path doesn't crash the
// whole server (the pipeline has many fire-and-forget background jobs).
process.on('unhandledRejection', (reason) => {
  console.warn('  ⚠  Unhandled promise rejection (non-fatal):', reason?.message || reason);
});

async function initialize() {
  const addr = `http://localhost:${PORT}`;
  console.log('');
  console.log('  🦅 Eagleye Bot (Orangebot Edition)');
  console.log('  ─────────────────────────────────');
  console.log(`  Server: ${addr}`);
  console.log('');

  // Run database migrations
  console.log('  Running migrations...');
  if (!getDB()) throw new Error('Database unavailable at startup');
  runMigrations();
  require('./server/services/billing').start();

  if (PUBLISHING_PREVIEW) {
    console.log('  Personal publishing preview ready; collectors, recovery, and scheduler are disabled.');
    return;
  }

  // Migrate legacy data from old items table
  const { run: migrateLegacy } = require('./server/migrations/002_migrate_legacy');
  migrateLegacy();

  const { backfillPublishedProvenance } = require('./server/services/date-contract');
  const publishedBackfill = backfillPublishedProvenance(getDB());
  if (publishedBackfill.scanned > 0) {
    console.log(`  🗓  Published-date contract: ${publishedBackfill.scanned} scanned, ${publishedBackfill.ok} parsed, ${publishedBackfill.unparseable} unparseable, ${publishedBackfill.missing} missing`);
  }

  // Apply static i18n translations (sources, topics)
  const { applyStaticTranslations } = require('./server/i18n/translations');
  const i18nResult = applyStaticTranslations(getDB());
  console.log(`  🌐 Static i18n: ${i18nResult.sources} sources + ${i18nResult.topics} topics translated`);

  const { markInterruptedJobs } = require('./server/services/jobs');
  // 启动时开启恢复评估：full-pipeline 以持久化阶段检查点续跑或明确拒绝；
  // 优雅停机路径仍走默认 recover=false（只标记失败，不创建补偿 job）。
  // Await reconciliation: the compensation job must be durably enqueued
  // before the scheduler starts and can enqueue its own daily run.
  const interruptedJobs = await markInterruptedJobs({ recover: true });
  if (interruptedJobs > 0) {
    console.log(`  🧹 Marked ${interruptedJobs} interrupted background job(s); recovery decisions logged above`);
  }

  if (shuttingDown) return;
  require('./server/services/intelligence').start();
  require('./server/services/radar').startRadar();
  require('./server/services/social-publishing').start();
  require('./server/services/bloomtaxon-research').start();

  // Optional: initial sync (disabled by default — user starts manually or via API)
  console.log('  System ready. Start sync via /api/sync');

  // Start the built-in scheduler heartbeat (daily FULL_PIPELINE / RESCORE_ALL).
  // Config persisted in user_data[scheduler_config]; default disabled until
  // turned on via the Settings page or /api/scheduler.
  try {
    const scheduler = require('./server/services/scheduler');
    scheduler.start();
  } catch (err) {
    console.warn('  ⚠  Scheduler failed to start (non-fatal):', err.message);
  }
  console.log('');
}

// Claim the port before migrations or recovery. A rejected startup must not
// leave a half-initialized process serving requests under the global handler.
let shuttingDown = false;
server.listen(PORT, process.env.EAGLEYE_HOST || undefined, () => {
  initialize().then(() => { ready = !shuttingDown; }).catch(error => {
    console.error('Eagleye startup failed:', error);
    process.exit(1);
  });
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  const stopped = require('./server/services/intelligence').stop();
  require('./server/services/billing').stop();
  require('./server/services/scheduler').stop();
  require('./server/services/social-publishing').stop();
  require('./server/services/bloomtaxon-research').stop();
  require('./server/services/kg-worker').stopKGWorkers();
  require('./server/services/radar').stopRadar();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      if (!PUBLISHING_PREVIEW) require('./server/services/jobs').markInterruptedJobs();
    } finally {
      closeDB();
      process.exit(0);
    }
  };
  const deadline = setTimeout(() => {
    server.closeAllConnections();
    finish();
  }, 10000);
  deadline.unref();
  const closed = new Promise(resolve => server.close(resolve));
  server.closeIdleConnections();
  await Promise.allSettled([closed, stopped, require('./server/services/llm-pool').shutdownPool()]);
  clearTimeout(deadline);
  finish();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
