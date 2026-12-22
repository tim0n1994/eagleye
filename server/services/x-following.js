/**
 * Eagleye — X Following Service
 *
 * Wraps the X Following connector with cancellation support for jobs.
 */

const { XFollowingConnector } = require('../connectors/x-following');
const { recordFailedAttempt, recordFetchDuration } = require('../connectors/index');
const { isJobCancelled } = require('./jobs');
const { withSourceSlot, recordCollection } = require('./collection-control');
const { classifyFetchError } = require('../connectors/base');

const connector = new XFollowingConnector();

async function syncXFollowing(opts = {}) {
  const { jobId, signal } = opts;
  return withSourceSlot('x-following', signal, async () => {
    const isCancelled = () => Boolean(signal?.aborted || (jobId && isJobCancelled(jobId)));
    if (isCancelled()) {
      return { cancelled: true, posts: 0 };
    }
    const startedAt = Date.now();
    const stats = { failed: 0 };
    const cancelledReceipt = () => {
      const durationMs = Math.max(0, Date.now() - startedAt);
      recordFetchDuration('x-following', durationMs);
      recordCollection('x-following', { ...stats, cancelled: true });
      return { ...stats, cancelled: true, posts: stats.fetched || 0, saved: stats.inserted || 0, duration_ms: durationMs };
    };
    try {
      // Pass the job cancellation signal through so an aborted job also aborts
      // in-flight feed pages instead of only being checked once up front.
      const items = await connector.fetch(undefined, { signal, stats, isCancelled });
      if (isCancelled()) return cancelledReceipt();
      if (stats.persisted) {
        const durationMs = Math.max(0, Date.now() - startedAt);
        recordFetchDuration('x-following', durationMs);
        let collectionError;
        if (stats.error) {
          const err = Object.assign(new Error(stats.error), { code: stats.error_code });
          if (err.code === 'RATE_LIMITED') err.status = 429;
          if (err.code === 'TIMEOUT') err.name = 'TimeoutError';
          recordFailedAttempt('x-following', err, durationMs);
          collectionError = classifyFetchError(err);
        }
        recordCollection('x-following', { ...stats, error: collectionError });
        return { ...stats, status: stats.error ? 'failed' : (stats.failed || stats.partial) ? 'partial' : 'completed',
          posts: stats.fetched, saved: stats.inserted, duration_ms: durationMs };
      }
      const saved = connector.saveItems(items, { returnDetails: true });
      if (saved?.error || saved?.failed) throw new Error(saved.error || 'X items could not be persisted');
      if (!Array.isArray(saved)) {
        recordCollection('x-following', { ...stats, ...saved, fetched: items.length, requestSucceeded: true, parsed: true });
      }
      recordFetchDuration('x-following', Math.max(0, Date.now() - startedAt));
      return { posts: items.length, saved: Array.isArray(saved) ? saved.length : saved.inserted,
        ...(stats.partial ? { status: 'partial', partial_errors: stats.partialErrors } : {}) };
    } catch (err) {
      if (isCancelled() || err?.name === 'CancelledError') return cancelledReceipt();
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (err && typeof err === 'object') err.duration_ms ??= durationMs;
      // The dedicated feed job does not pass through fetchSource(), so mirror
      // its pre-save failure bookkeeping here. Otherwise a failed X tick is
      // visible in background_jobs but the source health row remains stale.
      recordFailedAttempt('x-following', err, durationMs);
      if (stats.mode) recordCollection('x-following', { ...stats, error: classifyFetchError(err) });
      if (stats.persisted && jobId) {
        return { ...stats, status: 'failed', error: err.message, posts: stats.fetched, saved: stats.inserted, duration_ms: durationMs };
      }
      throw err;
    }
  });
}

module.exports = { syncXFollowing };
