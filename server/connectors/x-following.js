/**
 * Eagleye — X (Twitter) Following Connector
 *
 * Fetches latest tweets from a curated list of X accounts.
 *
 * Primary backend: agent-reach twitter-cli (`twitter user-posts`), which returns
 * structured JSON (exact metrics, ISO timestamps, media) — far richer than the
 * legacy Jina Reader path. See server/services/agent-reach.js for the bridge.
 *
 * Fallback backend: Jina Reader (https://r.jina.ai) renders public profile pages
 * to Markdown, which we parse. This is kept for resilience: if twitter-cli's
 * cookies expire (TWITTER_AUTH_TOKEN / TWITTER_CT0) or the tool isn't installed,
 * the source keeps producing items instead of going dark. The Jina path can also
 * read profiles without auth.
 *
 * Why two backends:
 *  - X closed the free API tier in 2023 and charges $100+/mo
 *  - twitter-cli gives clean structured data when authenticated (preferred)
 *  - Jina needs no auth but is rate-limited and loses exact metrics/dates
 *
 * Config (env or runtime):
 *  X_FOLLOWING_MODE="feed"|"hybrid"|"roster"|"per-user"   (default feed)
 *  X_FOLLOWING_USERS="elonmusk,sama,DHH,paulg"           (comma-separated, no @)
 *  X_FOLLOWING_CONFIG_PATH="/abs/path/to/users.txt"      (optional override)
 *  X_FOLLOWING_CACHE_TTL_MS=1800000                       (default 30 min, Jina path)
 *
 * Feed mode is the default and recommended mode. It strictly pages the
 * incremental following timeline via `twitter feed -t following ...`; it never
 * expands a feed failure into a 442-account per-user scan. Each page has a
 * hard abort deadline, and the whole feed run has a smaller budget than the
 * pipeline 180s source budget. A successfully persisted batch advances the
 * global user_data cursor first; a later failed page leaves that checkpoint
 * and saved rows intact for the next run. A failed attempt enters a cooldown
 * so the next scheduler tick cannot immediately repeat the same fault.
 * Hybrid mode (explicit X_FOLLOWING_MODE=hybrid) is feed-first with a bounded
 * legacy fallback: one outright feed failure per cooldown window degrades the
 * SAME run to the per-user scan (X_FOLLOWING_FULL_FALLBACK_COOLDOWN_MS,
 * default 24h — so a 2h timer can never repeat the full scan tick after tick).
 * The fallback results do not move the feed cursor; the next healthy feed run
 * re-pulls from the last feed checkpoint and dedup absorbs the overlap. A
 * cooldown-suppressed tick (FEED_COOLDOWN) never triggers the fallback scan.
 * Roster mode uses the saved handles even if the authenticated account has
 * no followings. Each tick processes at most 40 accounts sequentially, with
 * a durable checkpoint after each saved account and no Jina fan-out.
 * X_FOLLOWING_MODE=per-user is the explicit legacy escape hatch and keeps the
 * old path verbatim; it never touches the feed cursor.
 */

const { BaseConnector } = require('./base');
const { fetchURL } = require('../services/utils');
const { readXFollowingConfig, readBlocklist, isBlocked } = require('../services/x-following-config');
const reach = require('../services/agent-reach');
const userData = require('../db/user-data');
const { setTimeout: sleep } = require('node:timers/promises');
const { createHash } = require('node:crypto');

const CACHE = new Map(); // username -> { ts, posts }  (Jina path only)

// Incremental timeline cursor (user_data, global scope per the
// server-level-keys convention in server/db/user-data.js header).
const X_CURSOR_KEY = 'x_following_cursor';
// Feed failure backoff ledger (also global scope). This is deliberately
// separate from the data checkpoint: backoff must never move the cursor.
const X_FAILURE_KEY = 'x_following_failure';
const X_ROSTER_KEY = 'x_following_roster';

/**
 * Resolve the mode switch. Feed is the safe default because the legacy mode
 * serially scans every followed account. "hybrid" opts into the bounded
 * fallback lane; only the exact value "per-user" opts back into that
 * legacy behavior.
 */
function resolveXMode() {
  const raw = String(process.env.X_FOLLOWING_MODE || '').trim().toLowerCase();
  if (raw === 'per-user') return 'per-user';
  if (raw === 'hybrid') return 'hybrid';
  if (raw === 'roster') return 'roster';
  return 'feed';
}

/**
 * Read the incremental cursor {cursor, updated_at, ...} from user_data
 * (global scope). Storage failures degrade to "no cursor" — a broken cursor
 * table must not take the source down, it just makes the next run first-run.
 */
function readXCursor() {
  try {
    const row = userData.getValue(X_CURSOR_KEY);
    const cursor = row ? String(row.cursor ?? '') : '';
    if (!/^\d+$/.test(cursor)) return null;
    return { cursor, updated_at: row.updated_at || null };
  } catch (err) {
    console.warn(`  ⚠ X Following: cursor read failed (${err.message}) — assuming no cursor`);
    return null;
  }
}

/** Persist the cursor (global scope — machine-level watermark, no owner id). */
function writeXCursor(cursor, extra = {}) {
  try {
    userData.setValue(X_CURSOR_KEY, {
      cursor: String(cursor),
      updated_at: new Date().toISOString(),
      ...extra,
    }, userData.GLOBAL_SCOPE ?? '');
    return true;
  } catch (err) {
    console.warn(`  ⚠ X Following: cursor write failed (${err.message})`);
    return false;
  }
}

function readFailureState() {
  try {
    const row = userData.getValue(X_FAILURE_KEY);
    return row && typeof row === 'object' ? row : {};
  } catch (err) {
    console.warn(`  ⚠ X Following: failure state read failed (${err.message})`);
    return {};
  }
}

function writeFailureState(state) {
  try {
    userData.setValue(X_FAILURE_KEY, state, userData.GLOBAL_SCOPE ?? '');
  } catch (err) {
    console.warn(`  ⚠ X Following: failure state write failed (${err.message})`);
  }
}

/**
 * Compare tweet ids as integers. Snowflake ids are 19 digits — beyond
 * Number.MAX_SAFE_INTEGER — so they MUST go through BigInt (equal-length
 * strings would also compare fine lexicographically, BigInt also covers the
 * ragged-length case).
 */
function tweetIdLE(a, b) {
  const x = String(a);
  const y = String(b);
  if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
    try { return BigInt(x) <= BigInt(y); } catch { /* fall through */ }
  }
  return x <= y;
}

/** Retweets: recognized either by the explicit isRetweet flag or the "RT @" text prefix. */
function isRetweetTweet(tw) {
  return tw?.isRetweet === true || /^\s*RT\s+@/.test(String(tw?.text || ''));
}

function envInt(name, fallback, min, max) {
  const value = parseInt(process.env[name] || `${fallback}`, 10);
  const bounded = Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(bounded, max));
}

function parseRetryAfterMs(errorMessage) {
  const text = String(errorMessage || '');
  const retryAfter = text.match(/"retryAfter"\s*:\s*(\d+)/);
  if (retryAfter) return Math.max(1000, parseInt(retryAfter[1], 10) * 1000);

  const retryAfterDate = text.match(/"retryAfterDate"\s*:\s*"([^"]+)"/);
  if (retryAfterDate) {
    const target = Date.parse(retryAfterDate[1]);
    if (!Number.isNaN(target)) return Math.max(1000, target - Date.now());
  }

  if (/Upstream 429|rate limit/i.test(text)) return 20000;
  return 0;
}

/**
 * Detect network-level failures (timeout, DNS, connection reset/refused).
 * Distinct from HTTP errors: these mean the endpoint itself is unreachable,
 * which is what the fetch-loop circuit breaker keys on.
 */
function isNetworkError(err) {
  const text = String((err && err.message) || err);
  return /timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(text);
}

/**
 * Await one upstream call under a hard local deadline and the run abort
 * signal. Once this wrapper settles, a late upstream promise is ignored and
 * cannot mutate feed state or advance the checkpoint.
 */
function withHardDeadline(promise, signal, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (ok) resolve(value);
      else reject(value);
    };
    function onAbort() {
      finish(false, signal.reason || new Error(label + ' aborted'));
    }
    if (signal.aborted) {
      finish(false, signal.reason || new Error(label + ' aborted'));
      return;
    }
    timer = setTimeout(() => {
      const err = new Error(label + ' exceeded ' + timeoutMs + 'ms deadline');
      err.name = 'TimeoutError';
      finish(false, err);
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => promise).then(
      value => finish(true, value),
      err => finish(false, err),
    );
  });
}

function checkCollectionActive(signal, isCancelled) {
  signal?.throwIfAborted();
  if (isCancelled?.()) throw Object.assign(new Error('Collection cancelled'), { name: 'CancelledError' });
}

function saveFeedBatch(connector, items, stats) {
  let outcome;
  try {
    outcome = connector.saveItems(items, { returnDetails: true });
    if (!outcome || outcome.error || outcome.failed) {
      throw new Error(outcome?.error || 'items could not be saved');
    }
  } catch (error) {
    throw Object.assign(new Error('batch persistence failed: ' + error.message, { cause: error }), { code: 'PERSIST_FAILED' });
  }
  stats.persisted = true;
  stats.fetched += items.length;
  stats.inserted += outcome.items.length;
  stats.existing += outcome.existing || 0;
  stats.duplicates += outcome.duplicates || 0;
  stats.skipped += outcome.skipped || 0;
  return outcome.items;
}

class XFollowingConnector extends BaseConnector {
  constructor() {
    super('x-following');
  }

  filterItemsForSave(items) {
    const blocklist = readBlocklist();
    return blocklist.size ? items.filter(item => !isBlocked(item.author, blocklist)) : items;
  }

  /** Round 2 ① mode switch (static so the pipeline can consult it cheaply). */
  static resolveMode() {
    return resolveXMode();
  }

  /**
   * Load the user's curated following list.
   * Priority: config file → X_FOLLOWING_USERS (env) → default seed.
   */
  loadUserList() {
    const cfg = readXFollowingConfig();
    if (cfg.users.length > 0) return cfg.users;

    const envUsers = (process.env.X_FOLLOWING_USERS || '').split(',').map(s => s.trim().replace(/^@/, '')).filter(Boolean);
    if (envUsers.length > 0) return envUsers;

    // Seed list — a few high-quality tech accounts so the source has content out of the box
    return [
      'elonmusk',
      'sama',
      'paulg',
      'DHH',
      'naval',
      'pmarca',
      'daboreta',
      'karpathy',
      'ylecun',
      'AndrewYNg',
    ];
  }

  // ─── Primary backend: twitter-cli via agent-reach bridge ───────────────

  /**
   * Fetch a user's recent tweets via `twitter user-posts`.
   * Returns an array of normalized raw items (pre-`this.normalize`), or null
   * if twitter-cli is structurally unavailable (not installed / auth missing)
   * — null signals the caller to fall back to Jina for the whole run.
   */
  async _fetchUserTimelineTwitter(username, count, signal, sampling = false) {
    signal?.throwIfAborted();
    const result = await reach.twitterUserPosts(username, count, { signal });
    signal?.throwIfAborted();
    if (!result.ok) {
      if (sampling && !['ENOENT', 'SPAWN_ERROR', 'USER_UNAVAILABLE'].includes(result.code)) {
        throw Object.assign(new Error(`@${username}: ${result.code}: ${result.message}`), { code: result.code });
      }
      // Structural failures mean twitter-cli can't serve this run at all:
      // fall back to Jina rather than retrying twitter-cli per-user.
      if (result.code === 'ENOENT' || result.code === 'AUTH_REQUIRED' || result.code === 'SPAWN_ERROR') {
        return null;
      }
      // Transient errors (TIMEOUT / NOT_FOUND / EXIT_n) — treat as no posts for this user.
      console.warn(`  ⚠ twitter-cli @${username}: ${result.code} — ${result.message}`);
      return [];
    }
    return (result.data || []).filter(Boolean).map(tw => {
      const handle = tw.author?.screenName || username;
      const text = String(tw.text || '').replace(/\s+/g, ' ').trim();
      const tweetId = String(tw.id || '');
      const url = tweetId ? `https://x.com/${handle}/status/${tweetId}` : '';
      const m = tw.metrics || {};
      return {
        id: tweetId,
        url,
        text,
        isoDate: tw.createdAtISO || new Date().toISOString(),
        views: m.views || 0,
        likes: m.likes || 0,
        retweets: m.retweets || 0,
        replies: m.replies || 0,
        bookmarks: m.bookmarks || 0,
        author: handle,
        lang: tw.lang || 'und',
      };
    });
  }

  _twitterPostToItem(username, p, opts = {}) {
    const cleanedText = (p.text || '')
      .replace(/^Quote\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const titleText = cleanedText.length > 110 ? cleanedText.slice(0, 107) + '…' : cleanedText;
    const title = titleText ? `@${username}: ${titleText}` : `@${username} posted`;
    const score = p.likes + p.retweets * 2 + p.replies + p.views / 1000;
    return this.normalize({
      title,
      url: p.url,
      description: cleanedText,
      content: cleanedText,
      author: `@${username}`,
      publishedAt: p.isoDate,
      externalId: `x:${p.id}`,
      language: p.lang || 'en',
      score,
      sourcePayload: {
        tweetId: p.id,
        handle: username,
        backend: opts.backend || 'twitter-cli',
        views: p.views,
        likes: p.likes,
        retweets: p.retweets,
        replies: p.replies,
        bookmarks: p.bookmarks,
        xUrl: p.url,
      },
      popularity: {
        views: p.views,
        likes: p.likes,
        retweets: p.retweets,
        replies: p.replies,
        bookmarks: p.bookmarks,
      },
    });
  }

  // ─── Round 2 ① feed backend: incremental following timeline ────────────

  /**
   * Normalize a following-feed tweet to the same shape `_fetchUserTimelineTwitter`
   * produces (feed and user-posts emit the same twitter-cli item schema), so
   * `_twitterPostToItem` can be shared between both backends.
   */
  _normalizeFeedTweet(tw) {
    const handle = tw.author?.screenName || '';
    const text = String(tw.text || '').replace(/\s+/g, ' ').trim();
    const tweetId = String(tw.id || '');
    const url = tweetId ? `https://x.com/${handle}/status/${tweetId}` : '';
    const m = tw.metrics || {};
    return {
      id: tweetId,
      url,
      text,
      isoDate: tw.createdAtISO || new Date().toISOString(),
      views: m.views || 0,
      likes: m.likes || 0,
      retweets: m.retweets || 0,
      replies: m.replies || 0,
      bookmarks: m.bookmarks || 0,
      author: handle,
      lang: tw.lang || 'und',
    };
  }

  /**
   * A previous failed feed attempt suppresses the next immediate upstream
   * call. The cursor is never part of this ledger.
   */
  _feedAttemptAllowed(cooldownMs) {
    if (!(cooldownMs > 0)) return true;
    const state = readFailureState();
    const last = Date.parse(state.last_failure_at || '');
    const explicitNext = Date.parse(state.next_attempt_at || '');
    const nextAt = Number.isFinite(explicitNext)
      ? explicitNext
      : Number.isFinite(last) ? last + cooldownMs : 0;
    if (nextAt > Date.now()) {
      const seconds = Math.ceil((nextAt - Date.now()) / 1000);
      console.warn(`  ⛔ X Following: feed retry suppressed for ${seconds}s after ${state.last_failure_at}: ${state.reason || 'previous failure'}`);
      return false;
    }
    return true;
  }

  _recordFeedFailure(reason) {
    const now = Date.now();
    const cooldownMs = envInt('X_FOLLOWING_FAILURE_COOLDOWN_MS', 30 * 60 * 1000, 0, 24 * 3600 * 1000);
    const state = readFailureState();
    writeFailureState({
      ...state, // preserve last_full_fallback_at across feed-failure rewrites
      last_failure_at: new Date(now).toISOString(),
      next_attempt_at: new Date(now + cooldownMs).toISOString(),
      reason: String(reason).slice(0, 300),
      count: (state.count || 0) + 1,
    });
  }

  /**
   * Hybrid-only guard: has enough time passed since the last full per-user
   * fallback scan? Same ledger as the feed cooldown, but an independent knob
   * (X_FOLLOWING_FULL_FALLBACK_COOLDOWN_MS, default 24h) — the red line is
   * full-scan FREQUENCY, not feed retries.
   */
  _fallbackScanAllowed(fallbackCooldownMs) {
    if (!(fallbackCooldownMs > 0)) return true; // 0 disables the spacing guard
    const state = readFailureState();
    const last = Date.parse(state.last_full_fallback_at || '');
    if (!Number.isFinite(last)) return true;
    if (Date.now() - last < fallbackCooldownMs) {
      const hours = Math.ceil((fallbackCooldownMs - (Date.now() - last)) / 3600000);
      console.warn(`  ⛔ X Following: per-user fallback suppressed for ~${hours}h (last full fallback ${state.last_full_fallback_at})`);
      return false;
    }
    return true;
  }

  /**
   * Stamp the fallback attempt before the scan starts: a failed or partial
   * fallback still consumes the spacing window, so a broken downstream path
   * cannot be retried tick-after-tick.
   */
  _recordFallbackScan() {
    const state = readFailureState();
    writeFailureState({ ...state, last_full_fallback_at: new Date().toISOString() });
  }

  /**
   * Strict incremental feed mode: a feed fault is terminal for this run. It
   * never invokes user-posts or the legacy serial scanner.
   */
  async fetchViaFeed(users, { signal, limit, stats = {}, isCancelled, feedItems = [] } = {}) {
    signal?.throwIfAborted();
    Object.assign(stats, { mode: 'feed', fetched: 0, inserted: 0, existing: 0, duplicates: 0, skipped: 0 });
    const cooldownMs = envInt('X_FOLLOWING_FAILURE_COOLDOWN_MS', 30 * 60 * 1000, 0, 24 * 3600 * 1000);
    if (!this._feedAttemptAllowed(cooldownMs)) {
      const err = new Error('X Following feed retry suppressed by failure cooldown');
      err.name = 'UpstreamCooldownError';
      err.code = 'FEED_COOLDOWN';
      throw err;
    }

    // Keep the connector-owned ceiling far below fetchSource's default 180s.
    // The ceiling can be tuned downward, but is capped at two minutes so a bad
    // environment value cannot recreate the multi-hour stall.
    const totalMs = envInt('X_FOLLOWING_FEED_TOTAL_TIMEOUT_MS', 30000, 5000, 120000);
    const deadline = Date.now() + totalMs;
    const runController = new AbortController();
    const runSignal = runController.signal;
    const externalAbort = () => runController.abort(signal.reason);
    signal?.addEventListener('abort', externalAbort, { once: true });
    const totalError = new Error('X Following feed run exceeded ' + totalMs + 'ms budget');
    totalError.name = 'TimeoutError';
    const totalTimer = setTimeout(() => runController.abort(totalError), totalMs);

    try {
      await this._fetchViaFeedInner(users, {
        signal: runSignal,
        controller: runController,
        callerSignal: signal,
        deadline,
        feedItems, stats, isCancelled, limit,
      });
      return feedItems;
    } catch (err) {
      if (signal?.aborted || err.name === 'CancelledError' || isCancelled?.()) throw err;
      console.warn(`  ⚠ X Following: feed mode failed (${err.message})`);
      this._recordFeedFailure(err.message);
      // Completed page batches and their cursor checkpoints stay durable, but
      // the round must fail so source health and the X job expose the upstream
      // outage instead of reporting a false zero-post success.
      throw err;
    } finally {
      clearTimeout(totalTimer);
      signal?.removeEventListener('abort', externalAbort);
    }
  }

  async _fetchViaFeedInner(users, { signal, controller, callerSignal, deadline, feedItems, stats, isCancelled, limit }) {
    // Case-insensitive following set: config handles → canonical spelling.
    const following = new Map();
    for (const u of users) {
      const handle = String(u).replace(/^@/, '');
      following.set(handle.toLowerCase(), handle);
    }

    const cursorRow = readXCursor();
    const sinceId = cursorRow?.cursor || null;
    const pageSize = envInt('X_FOLLOWING_FEED_PAGE_SIZE', 200, 20, 400);
    const maxPages = envInt('X_FOLLOWING_FEED_MAX_PAGES', 10, 1, 50);
    const pageTimeoutMs = envInt('X_FOLLOWING_FEED_PAGE_TIMEOUT_MS', 8000, 1000, 30000);
    const dbBatchSize = envInt('X_FOLLOWING_DB_BATCH_SIZE', 50, 1, 200);
    // The feed is not strictly sorted: pinned/injected old tweets can land
    // mid-page. Only a run of at/below-cursor entries confirms the watermark.
    const confirmRun = envInt('X_FOLLOWING_CURSOR_CONFIRM_RUN', 8, 1, 100);
    const includeRt = process.env.X_FOLLOWING_INCLUDE_RT === '1';

    let checkpointId = sinceId;
    let reachedCursor = false;
    let hitBottom = false;
    let pagesFetched = 0;
    let nextToken = null;
    let cursorRun = 0;
    const sampleIds = limit === undefined ? null : new Set();

    const maxId = (a, b) => (a === null || tweetIdLE(a, b) ? b : a);
    const writeCheckpoint = (cursor, extra) => {
      if (!cursor || (checkpointId && tweetIdLE(cursor, checkpointId))) return;
      const ok = writeXCursor(cursor, { mode: 'feed', checkpoint: true, ...extra });
      if (!ok) throw Object.assign(new Error('cursor checkpoint write failed'), { code: 'PERSIST_FAILED' });
      checkpointId = cursor;
    };
    const persistPage = (pageNumber, pageItems, pageItemIds, pageMaxId) => {
      checkCollectionActive(signal, isCancelled);
      const metadata = { pages: pageNumber, batch_size: dbBatchSize, page_complete: true };
      if (pageItems.length === 0) {
        return writeCheckpoint(pageMaxId, { ...metadata, items: 0 });
      }

      let persistedCount = 0;
      for (let offset = 0; offset < pageItems.length; offset += dbBatchSize) {
        const items = pageItems.slice(offset, offset + dbBatchSize);
        const batchIds = pageItemIds.slice(offset, offset + dbBatchSize);
        checkCollectionActive(signal, isCancelled);
        const saved = saveFeedBatch(this, items, stats);
        feedItems.push(...saved);
        persistedCount += saved.length;
        const batchMaxId = batchIds.reduce((acc, id) => maxId(acc, id), null);
        writeCheckpoint(batchMaxId, {
          ...metadata,
          items: persistedCount,
          page_complete: false,
        });
      }

      writeCheckpoint(pageMaxId, { ...metadata, items: persistedCount });
    };

    console.log(`  🐦 X Following: feed mode (page=${pageSize}, cap=${maxPages}, cursor=${sinceId || 'none'}, confirm_run=${confirmRun}, rt=${includeRt ? 'keep' : 'filter'})...`);

    while (pagesFetched < maxPages) {
      checkCollectionActive(signal, isCancelled);
      const remainingMs = deadline - Date.now();
      const pageBudgetMs = Math.min(pageTimeoutMs, Math.max(1, remainingMs));
      if (pageBudgetMs < 1000) {
        const err = new Error('X Following feed run exhausted its time budget');
        err.name = 'TimeoutError';
        throw err;
      }

      const args = ['feed', '-t', 'following', '-n', String(pageSize), '--json'];
      if (nextToken) args.push('--cursor', nextToken);
      const pageError = new Error('X Following feed page exceeded ' + pageBudgetMs + 'ms deadline');
      pageError.name = 'TimeoutError';
      const pageTimer = setTimeout(() => controller.abort(pageError), pageBudgetMs);
      let result;
      try {
        result = await withHardDeadline(
          reach.runReach('twitter', args, { jsonMode: 'cli-json', signal, timeoutMs: pageBudgetMs }),
          signal,
          pageBudgetMs,
          'X Following feed page',
        );
      } catch (err) {
        if (callerSignal?.aborted) throw err;
        console.warn(`  ⚠ X Following: feed page failed after ${pagesFetched} completed page(s): ${err.message}`);
        throw err;
      } finally {
        clearTimeout(pageTimer);
      }

      pagesFetched++;
      if (!result || result.ok !== true) {
        const reason = `${result?.code || 'unknown'} — ${result?.message || ''}`;
        console.warn(`  ⚠ X Following: feed failed after ${pagesFetched} page(s); keeping completed checkpoint: ${reason}`);
        const err = new Error(`X Following feed failed: ${reason}`);
        err.code = result?.code || 'FEED_FAILED';
        throw err;
      }

      const tweets = Array.isArray(result.data) ? result.data
        : (result.raw && Array.isArray(result.raw.data)) ? result.raw.data : [];
      // twitter-cli can return {ok:true,data:[]} when its ClientTransaction
      // bootstrap is broken. Treat an empty first page as an upstream failure,
      // otherwise the source is recorded as healthy/empty indefinitely.
      // Empty later pages remain a normal bottom-of-feed condition.
      if (pagesFetched === 1 && tweets.length === 0) {
        const err = new Error('X Following feed returned an empty first page');
        err.name = 'UpstreamEmptyError';
        err.code = 'EMPTY_FEED';
        throw err;
      }
      checkCollectionActive(signal, isCancelled);
      stats.requestSucceeded = true;
      stats.parsed = true;
      const pageItems = [];
      const pageItemIds = [];
      const seenIds = sampleIds || new Set();
      let pageMaxId = checkpointId;

      for (const tw of tweets) {
        if (!tw || tw.id === undefined || tw.id === null) continue;
        const id = String(tw.id);
        if (sinceId && tweetIdLE(id, sinceId)) {
          cursorRun++;
          if (cursorRun >= confirmRun) {
            reachedCursor = true;
            break;
          }
          continue;
        }
        cursorRun = 0;
        pageMaxId = maxId(pageMaxId, id);
        const handle = following.get(String(tw.author?.screenName || '').toLowerCase());
        if (!handle) continue;
        if (!includeRt && isRetweetTweet(tw)) continue;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        pageItems.push(this._twitterPostToItem(handle, this._normalizeFeedTweet(tw), { backend: 'twitter-feed' }));
        pageItemIds.push(id);
      }

      if (limit !== undefined) {
        feedItems.push(...pageItems.slice(0, limit - feedItems.length));
        if (feedItems.length >= limit) break;
      } else persistPage(pagesFetched, pageItems, pageItemIds, pageMaxId);
      if (reachedCursor) break;

      const token = result.raw?.cursor ?? result.cursor;
      const tokenStr = token === undefined || token === null ? '' : String(token);
      if (!tokenStr) {
        hitBottom = true;
        break;
      }
      if (nextToken !== null && tokenStr === nextToken) {
        console.warn('  ⚠ X Following: feed cursor token stopped advancing — treating as bottom');
        hitBottom = true;
        break;
      }
      nextToken = tokenStr;
    }

    const hitPageCap = !reachedCursor && !hitBottom && pagesFetched >= maxPages;
    console.log(`  🐦 X Following: ${feedItems.length} ${limit === undefined ? 'persisted' : 'sampled'} post(s) from following feed (${pagesFetched} page(s)${reachedCursor ? ', cursor confirmed' : hitBottom ? ', hit bottom' : hitPageCap ? ', hit page cap' : ''})`);
  }

  // ─── Fallback backend: Jina Reader ─────────────────────────────────────

  /**
   * Parse Jina Reader Markdown into discrete tweet objects.
   *
   * Two output shapes are supported:
   *  1) Date+URL headers (most public profiles):
   *       [Jun 3](https://x.com/handle/status/123)
   *       Tweet text here...
   *       [24M](https://x.com/.../analytics)
   *
   *  2) Image-only/limited profiles (e.g. paulg):
   *       Text block
   *       [![Image 1: ...](url)](https://x.com/handle/status/ID/photo/1)
   *       Next text block
   *       ...
   *     Here we associate each image+status URL with the text block immediately
   *     preceding it.
   */
  parseJinaMarkdown(md, username) {
    const tweets = [];
    const lines = md.split('\n');

    // Find the "posts" section anchor
    const postsStartIdx = lines.findIndex(l => /’s posts|posts$/i.test(l));
    if (postsStartIdx < 0) return tweets;

    // Strategy: walk forward, accumulate text in a buffer, and when we hit
    // a status URL (either as [date](url) or as an image link), flush the
    // buffer as a new tweet.
    let buffer = [];
    let lastTweetId = null;
    let lastStatusUrl = null;
    let lastDateLabel = '';
    let lastMetrics = { views: 0, likes: 0, retweets: 0, replies: 0 };
    let metricsBuffer = { views: 0, likes: 0, retweets: 0, replies: 0 };
    let firstDateLinkSeen = false;

    const flush = () => {
      if (!lastTweetId) return;
      const text = buffer.join(' ').trim();
      tweets.push({
        id: lastTweetId,
        url: lastStatusUrl,
        text,
        dateLabel: lastDateLabel,
        isoDate: this.approxDateFromLabel(lastDateLabel),
        views: lastMetrics.views,
        likes: lastMetrics.likes,
        retweets: lastMetrics.retweets,
        replies: lastMetrics.replies,
        bookmarks: 0,
        author: username,
        lang: 'und',
      });
      buffer = [];
      lastTweetId = null;
      lastStatusUrl = null;
      lastDateLabel = '';
      lastMetrics = { views: 0, likes: 0, retweets: 0, replies: 0 };
    };

    for (let i = postsStartIdx + 1; i < lines.length; i++) {
      const line = lines[i];

      // Stop at next major section
      if (/^#+\s/.test(line) && i > postsStartIdx + 1) break;

      // Pattern A: [Mon DD](https://x.com/handle/status/ID)
      const dateLinkMatch = line.match(/\[([A-Z][a-z]{2}\s+\d{1,2}(?:,\s+\d{4})?)\]\((https:\/\/x\.com\/([a-zA-Z0-9_]+)\/status\/(\d+))\)/);
      if (dateLinkMatch) {
        // Skip date-links for handles other than the user we're parsing.
        // Jina Reader surfaces quoted tweets by re-rendering the original
        // tweet (with its own [Mon DD](url)) inside the quote card; if we
        // naively accept that link, the next flush() will attribute the
        // quoted content to the wrong tweet ID. We require the link handle
        // to match the profile owner — except for the very first hit, where
        // we still need to drop the byline "Pinned / Name / @handle".
        const linkHandle = dateLinkMatch[3];
        if (linkHandle !== username) continue;
        // First date link — drop the byline "Pinned / Name / @handle" that
        // precedes the first tweet. Subsequent date links flush normally.
        if (!firstDateLinkSeen) {
          firstDateLinkSeen = true;
          buffer = [];
        }
        flush();
        lastDateLabel = dateLinkMatch[1];
        lastStatusUrl = dateLinkMatch[2];
        lastTweetId = dateLinkMatch[4];
        metricsBuffer = { views: 0, likes: 0, retweets: 0, replies: 0 };
        continue;
      }

      // Pattern B: image link containing status URL  ![...](url)(https://x.com/HANDLE/status/ID/...)
      // Skip if the URL points to the profile (no /status/) or to analytics.
      const imgStatusMatch = line.match(/\]\((https:\/\/x\.com\/([a-zA-Z0-9_]+)\/status\/(\d+))(?:\/photo\/\d+)?\)/);
      if (imgStatusMatch && !line.includes('analytics') && imgStatusMatch[2] === username) {
        if (!firstDateLinkSeen) {
          firstDateLinkSeen = true;
          buffer = [];
        }
        flush();
        lastStatusUrl = `https://x.com/${username}/status/${imgStatusMatch[3]}`;
        lastTweetId = imgStatusMatch[3];
        if (!lastDateLabel) lastDateLabel = 'Recent';
        metricsBuffer = { views: 0, likes: 0, retweets: 0, replies: 0 };
        continue;
      }

      // Skip byline lines that link to the user's own profile (not a status).
      // Format: [Name ![img]](https://x.com/username) or [@handle](https://x.com/username)
      // Tolerate image links, trailing whitespace, and optional trailing slash.
      const profileLinkRe = new RegExp(String.raw`\]\(https?://x\.com/${username}(?:/photo)?\)?\s*$`);
      if (profileLinkRe.test(line)) continue;
      if (new RegExp(`^\\[@?[A-Za-z0-9_.]+\\]\\(https?://x\\.com/${username}\\)?\\s*$`).test(line)) continue;
      if (line.trim() === 'Pinned') continue;
      // Skip header navigation links (Posts / Replies / Media etc)
      if (/^\[(Posts|Replies|Media|Highlights|Articles)\]\(https?:\/\/x\.com\//.test(line)) continue;

      // Metrics line: [123](https://x.com/.../analytics) or [24M](...)
      // Also skip empty metrics brackets like [](https://.../analytics) — these
      // are Jina placeholders for tweets with no public metrics yet.
      if (/^\[\]\(https?:\/\/.*analytics/.test(line)) continue;
      const metricsMatch = line.match(/\[([\d.,]+)([KM]?)\]\(https?:\/\/.*analytics/);
      if (metricsMatch) {
        const num = parseFloat(metricsMatch[1].replace(/,/g, ''));
        const mult = metricsMatch[2] === 'K' ? 1000 : metricsMatch[2] === 'M' ? 1000000 : 1;
        const val = Math.round(num * mult);
        if (metricsBuffer.views === 0) metricsBuffer.views = val;
        else if (metricsBuffer.likes === 0) metricsBuffer.likes = val;
        else if (metricsBuffer.retweets === 0) metricsBuffer.retweets = val;
        else metricsBuffer.replies = val;
        lastMetrics = { ...metricsBuffer };
        continue;
      }

      // Skip pure image/icon lines and blank lines
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('![') && trimmed.length < 250) continue;
      if (/^!?\[Image \d+/.test(trimmed) && trimmed.length < 250) continue;
      if (/^Click to (Follow|Refresh)/.test(trimmed)) continue;

      // Strip remaining markdown noise
      const cleaned = trimmed
        .replace(/\[(\d+(?:\.\d+)?[KM]?)\]\(https?:\/\/[^)]+\)/g, '')
        .replace(/!\[.*?\]\(.*?\)/g, '')
        .replace(/\]\(https?:\/\/[^)]+\)/g, '')
        .replace(/\[(Joined [^]]+)\]\(https?:\/\/[^)]+\)/g, '')
        .replace(/\[(\d+\s*Posts?)\]\(https?:\/\/[^)]+\)/gi, '')
        .replace(new RegExp(`^\\[@?${username}\\]\\(https?://[^\\)]+\\)`, 'i'), '')
        .replace(new RegExp(`^\\[@?[A-Z][a-z]+\\s+\\[@?${username}\\]`, 'i'), '')
        .trim();

      if (cleaned) buffer.push(cleaned);
    }

    // Flush the last one
    flush();

    return tweets;
  }

  /**
   * Convert X's "Jun 3" / "Mar 19, 2024" labels to ISO 8601.
   * X omits the year for recent posts (assumes current year).
   */
  approxDateFromLabel(label) {
    const now = new Date();
    const year = now.getFullYear();
    const months = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
    const m = label.match(/^([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s+(\d{4}))?$/);
    if (!m) return now.toISOString();
    const yyyy = m[3] ? parseInt(m[3]) : year;
    const mm = months[m[1]];
    const dd = parseInt(m[2]);
    if (mm === undefined || isNaN(dd)) return now.toISOString();
    return new Date(Date.UTC(yyyy, mm, dd, 12, 0, 0)).toISOString();
  }

  async fetchUserTimelineJina(username, attempt = 1, signal, sampling = false) {
    signal?.throwIfAborted();
    const ttl = parseInt(process.env.X_FOLLOWING_CACHE_TTL_MS || '1800000', 10);
    const cached = CACHE.get(username);
    if (cached && Date.now() - cached.ts < ttl) {
      return cached.posts;
    }
    const url = `https://r.jina.ai/https://x.com/${encodeURIComponent(username)}`;
    const timeoutMs = envInt('X_FOLLOWING_FETCH_TIMEOUT_MS', 8000, 2000, 30000);
    let md;
    try {
      md = await fetchURL(url, { timeoutMs, signal });
      signal?.throwIfAborted();
    } catch (err) {
      signal?.throwIfAborted();
      if (err.name === 'AbortError') throw err;
      const maxRetries = envInt('X_FOLLOWING_RETRIES', 2, 0, 5);
      const retryAfterMs = parseRetryAfterMs(err.message);
      const maxWaitMs = envInt('X_FOLLOWING_MAX_RETRY_MS', 45000, 1000, 120000);
      if (retryAfterMs > 0 && attempt <= maxRetries) {
        const waitMs = Math.min(retryAfterMs, maxWaitMs);
        console.warn(`  ⚠ Jina rate-limited @${username}, retry ${attempt}/${maxRetries} in ${Math.ceil(waitMs / 1000)}s`);
        await sleep(waitMs, undefined, { signal });
        return this.fetchUserTimelineJina(username, attempt + 1, signal, sampling);
      }
      console.warn(`  ⚠ Jina fetch failed for @${username}: ${err.message}`);
      if (sampling) throw err;
      // Network-level failures bubble up (tagged) so the fetch loop's circuit
      // breaker can abort the whole source when Jina is unreachable, instead
      // of waiting out every user's timeout.
      if (isNetworkError(err)) {
        const netErr = new Error(err.message);
        netErr.networkError = true;
        throw netErr;
      }
      return [];
    }
    if (!md || md.length < 100) {
      if (sampling) throw new Error(`Empty Jina response for @${username}`);
      console.warn(`  ⚠ Empty response from Jina for @${username}`);
      return [];
    }
    const posts = this.parseJinaMarkdown(md, username);
    CACHE.set(username, { ts: Date.now(), posts });
    return posts;
  }

  async fetch(_date, { signal, stats = {}, limit, isCancelled, committedItems = [] } = {}) {
    signal?.throwIfAborted();
    if (limit !== undefined) stats.partial = true;
    const users = this.loadUserList();
    if (users.length === 0) {
      console.log('  ⚠ X Following: no users configured (set X_FOLLOWING_USERS env or ~/.eagleye/x-following.txt)');
      return [];
    }

    // Feed is the default and recommended incremental path. The serial
    // scanner is available only through the explicit legacy switch.
    if (resolveXMode() === 'per-user') {
      console.warn('  ⚠ X Following: explicit legacy per-user mode — serially scanning configured accounts; prefer the feed default');
      return this.fetchViaPerUser(users, { signal, limit });
    }
    if (resolveXMode() === 'hybrid') {
      return this.fetchHybrid(users, { signal, limit, stats, isCancelled, committedItems });
    }
    if (resolveXMode() === 'roster') {
      return this.fetchViaRoster(users, { signal, stats, limit, isCancelled, committedItems });
    }
    return this.fetchViaFeed(users, { signal, limit, stats, isCancelled, feedItems: limit === undefined ? committedItems : [] });
  }

  /** One paced roster batch. Commit each user's rows before advancing its checkpoint. */
  async fetchViaRoster(users, { signal, stats, limit, isCancelled, committedItems = [] }) {
    const { getDB } = require('../db/connection');
    if (!getDB()) throw new Error('Database unavailable for roster checkpoint');
    const hash = createHash('sha256').update(users.map(u => u.toLowerCase()).join('\n')).digest('hex');
    const previous = userData.getValue(X_ROSTER_KEY) || {};
    const state = previous.roster_hash === hash ? previous : {
      roster_hash: hash, next_index: 0, completed_cycles: 0, unavailable: {},
    };
    const sampling = limit !== undefined;
    Object.assign(stats, { requestSucceeded: false, parsed: false });
    const batchSize = Math.min(users.length, envInt('X_FOLLOWING_ROSTER_BATCH_SIZE', 40, 1, 50));
    const perUser = envInt('X_FOLLOWING_TWEETS_PER_USER', 5, 1, 40);
    const spacingMs = envInt('X_FOLLOWING_ROSTER_DELAY_MS', 3000, 1000, 60000);
    const timeoutMs = envInt('X_FOLLOWING_ROSTER_USER_TIMEOUT_MS', 45000, 5000, 60000);
    const deadline = Date.now() + Math.max(timeoutMs + 1000,
      envInt('X_FOLLOWING_ROSTER_TOTAL_TIMEOUT_MS', 600000, 10000, 900000));
    const items = sampling ? [] : committedItems;
    Object.assign(stats, { mode: 'roster', persisted: !sampling, roster_size: users.length,
      attempted: 0, succeeded: 0, failed: 0, fetched: 0, inserted: 0, duplicates: 0,
      skipped: 0, retries: 0, unavailable: [], unavailable_deferred: 0,
      start_index: state.next_index, next_index: state.next_index,
      next_user: users[state.next_index], completed_cycles: state.completed_cycles });
    state.unavailable ||= {};
    const checkpoint = () => {
      if (sampling) return;
      checkCollectionActive(signal, isCancelled);
      Object.assign(stats, { next_index: state.next_index, next_user: users[state.next_index],
        completed_cycles: state.completed_cycles, unavailable_total: Object.keys(state.unavailable).length });
      Object.assign(state, { roster_size: users.length, next_user: stats.next_user,
        updated_at: new Date().toISOString(), last_batch: { ...stats } });
      userData.setValue(X_ROSTER_KEY, state);
    };
    // Retry transient gaps once on the next scheduled batch. Old checkpoints
    // kept these in last_batch only. Charge rechecks to the same account cap
    // and never advance the regular cursor for them.
    const transientCodes = new Set(['NETWORK_ERROR', 'TIMEOUT']);
    const previousGaps = state.retry_users ?? (state.last_batch?.partialErrors || [])
      .filter(e => transientCodes.has(e.code)).map(e => e.username);
    const upcoming = new Set(Array.from({ length: batchSize }, (_, n) => users[(state.next_index + n) % users.length]));
    const maxGaps = Math.min(2, Math.floor(batchSize / 2));
    state.retry_users = sampling ? [] : [...new Set(previousGaps)]
      .filter(name => users.includes(name) && !upcoming.has(name)).slice(0, maxGaps);
    const rechecks = state.retry_users.length;
    stats.rechecked = stats.recovered = 0;
    let rechecking = false;
    const advance = () => {
      if (rechecking) {
        state.retry_users.shift();
      } else {
        state.next_index = (state.next_index + 1) % users.length;
        if (state.next_index === 0) {
          state.completed_cycles++;
          state.last_cycle_at = new Date().toISOString();
        }
      }
      state.next_attempt_at = null;
      state.last_error = null;
      state.last_error_code = null;
      checkpoint();
    };
    if (Date.parse(previous.next_attempt_at || '') > Date.now()) {
      stats.error = `X roster paused until ${previous.next_attempt_at}: ${previous.last_error || 'upstream cooldown'}`;
      stats.error_code = previous.last_error_code || 'FEED_COOLDOWN';
      if (sampling) throw Object.assign(new Error(stats.error), { code: stats.error_code });
      return items;
    }
    const isTransient = response => !response.ok && transientCodes.has(response.code);
    let consecutiveFailures = 0;
    for (let i = 0; i < batchSize; i++) {
      signal?.throwIfAborted();
      if (i) await sleep(spacingMs, undefined, { signal });
      // Stop cleanly between accounts; do not start work beyond this batch's budget.
      if (Date.now() + timeoutMs > deadline) break;
      rechecking = i < rechecks;
      const username = rechecking ? state.retry_users[0] : users[state.next_index];
      const unavailable = state.unavailable[username];
      const retryAt = Date.parse(unavailable?.next_retry_at || '') || Date.parse(unavailable?.at || '') + 86400000;
      if (unavailable && retryAt > Date.now()) {
        stats.skipped++;
        stats.unavailable_deferred++;
        advance();
        continue;
      }
      stats.attempted++;
      const userDeadline = Math.min(deadline, Date.now() + timeoutMs);
      const count = sampling ? Math.min(perUser, limit - items.length) : perUser;
      if (rechecking) stats.rechecked++;
      // Leave enough time for a fresh CLI connection, including the pause.
      // Small explicit timeouts retain a single full-length first attempt.
      const retryDelay = 3000;
      const firstMs = timeoutMs >= 30000 ? Math.floor((timeoutMs - retryDelay) / 2) : timeoutMs;
      let result = await reach.twitterUserPosts(username, count, { signal, timeoutMs: firstMs });
      if (isTransient(result) && userDeadline - Date.now() > retryDelay + 10000) {
        await sleep(retryDelay, undefined, { signal });
        checkCollectionActive(signal, isCancelled);
        const remaining = userDeadline - Date.now();
        if (remaining > 0) {
          stats.retries++;
          result = await reach.twitterUserPosts(username, count, { signal, timeoutMs: remaining });
        }
      }
      checkCollectionActive(signal, isCancelled);
      if (!result.ok && result.code !== 'USER_UNAVAILABLE') {
        stats.failed++;
        const error = `@${username}: ${result.code}: ${String(result.message).slice(0, 300)}`;
        (stats.partialErrors ||= []).push({ username, code: result.code });
        const transient = isTransient(result);
        if (transient && !sampling && !rechecking && state.retry_users.length < maxGaps) {
          state.retry_users.push(username);
        }
        // An isolated transport failure should not prevent sampling the rest.
        // Two in a row indicate a wider outage. Preserve the cursor on auth
        // and rate limits so cooling down does not silently skip a user.
        if (!['AUTH_REQUIRED', 'RATE_LIMITED'].includes(result.code)) advance();
        if (transient && ++consecutiveFailures < 2) {
          console.warn(`  ⚠ X roster deferred account: ${error}`);
          continue;
        }
        stats.error = error;
        stats.error_code = result.code;
        state.last_error = error;
        state.last_error_code = result.code;
        state.next_attempt_at = new Date(Date.now() + 30 * 60000).toISOString();
        if (sampling) {
          // Record upstream backoff while preserving the scheduled roster position.
          const latest = userData.getValue(X_ROSTER_KEY) || {};
          userData.setValue(X_ROSTER_KEY, { ...latest, next_attempt_at: state.next_attempt_at,
            last_error: error, last_error_code: result.code });
          if (!items.length) throw Object.assign(new Error(error), { code: result.code });
        } else checkpoint();
        console.warn(`  ⚠ X roster paused: ${error}`);
        return items;
      }
      consecutiveFailures = 0;
      if (!result.ok) {
        // A suspended/deleted/private target must not block the remaining roster.
        // Keep coverage gaps visible, without treating an unavailable target as
        // a failed collector. Recheck after 1/2/4/7 days; retain the full roster.
        const failures = (Number(unavailable?.failures) || 0) + 1;
        state.unavailable[username] = { at: new Date().toISOString(), reason: result.message, failures,
          next_retry_at: new Date(Date.now() + Math.min(7, 2 ** Math.min(failures - 1, 3)) * 86400000).toISOString() };
        stats.unavailable.push(username);
        stats.skipped++;
      } else {
        stats.requestSucceeded = true;
        stats.parsed = true;
        const posts = (result.data || []).filter(tw => process.env.X_FOLLOWING_INCLUDE_RT === '1' || !isRetweetTweet(tw))
          .map(tw => this._normalizeFeedTweet(tw)).filter(p => p.id && p.text);
        const batch = posts.map(p => this._twitterPostToItem(username, p, { backend: 'twitter-cli-roster' }));
        stats.succeeded++;
        stats.fetched += batch.length;
        if (sampling) {
          items.push(...batch.slice(0, limit - items.length));
          if (items.length >= limit) break;
          advance();
          continue;
        }
        const outcome = this.saveItems(batch, { returnDetails: true });
        if (outcome.error || outcome.failed) throw new Error('Roster persistence failed: ' + (outcome.error || outcome.failed));
        items.push(...outcome.items);
        if (rechecking) stats.recovered++;
        stats.inserted += outcome.inserted;
        stats.duplicates += outcome.duplicates + outcome.existing;
        stats.skipped += outcome.skipped;
        delete state.unavailable[username];
        console.log(`  𝕏 roster @${username}: ${batch.length} posts, ${outcome.inserted} new (${stats.attempted}/${batchSize})`);
      }
      advance();
    }
    // Preserve a batch summary even when the time budget stopped it early.
    stats.partial = sampling || stats.failed > 0;
    checkpoint();
    return items;
  }

  /**
   * Hybrid lane: feed-first with a bounded per-user degradation. An outright
   * feed failure degrades the SAME run to the legacy scan at most once per
   * X_FOLLOWING_FULL_FALLBACK_COOLDOWN_MS (default 24h), so the 2h timer
   * cannot repeat the full 442-account scan on consecutive ticks. A
   * cooldown-suppressed tick (FEED_COOLDOWN) is a no-op, never a scan. The
   * fallback does not move the feed cursor; a later healthy feed run resumes
   * from the last checkpoint and dedup absorbs the overlap.
   */
  async fetchHybrid(users, { signal, limit, stats = {}, isCancelled, committedItems = [] } = {}) {
    const feedItems = limit === undefined ? committedItems : [];
    signal?.throwIfAborted();
    try {
      return await this.fetchViaFeed(users, { signal, limit, stats, isCancelled, feedItems });
    } catch (err) {
      checkCollectionActive(signal, isCancelled);
      if (err.name === 'CancelledError') throw err;
      if (['FEED_COOLDOWN', 'PERSIST_FAILED'].includes(err.code)) throw err;
      if (limit !== undefined && ['AUTH_REQUIRED', 'RATE_LIMITED'].includes(err.code)) throw err;
      const fallbackMs = envInt('X_FOLLOWING_FULL_FALLBACK_COOLDOWN_MS', 24 * 3600 * 1000, 0, 7 * 24 * 3600 * 1000);
      if (!this._fallbackScanAllowed(fallbackMs)) throw err;
      console.warn(`  ⚠ X Following: hybrid mode — feed failed (${err.message}); degrading to one bounded per-user scan`);
      this._recordFallbackScan();
      stats.mode = 'hybrid';
      stats.partial = true;
      (stats.partialErrors ||= []).push({ mode: 'feed', code: err.code || 'FEED_FAILED' });
      const fallback = await this.fetchViaPerUser(users, { signal, limit });
      checkCollectionActive(signal, isCancelled);
      if (limit !== undefined) {
        const seen = new Set(feedItems.map(item => item.external_id));
        for (const item of fallback) {
          if (!seen.has(item.external_id)) feedItems.push(item);
          seen.add(item.external_id);
          if (feedItems.length >= limit) break;
        }
        if (!feedItems.length) throw err;
        return feedItems;
      }
      if (!stats.persisted) return fallback;
      if (fallback.length) feedItems.push(...saveFeedBatch(this, fallback, stats));
      return feedItems;
    }
  }

  async fetchViaPerUser(users, { signal, limit } = {}) {
    signal?.throwIfAborted();

    const sampling = limit !== undefined;
    const perUser = Math.min(limit ?? Infinity, envInt('X_FOLLOWING_TWEETS_PER_USER', 5, 1, 40));
    const concurrency = Math.min(limit ?? Infinity, envInt('X_FOLLOWING_CONCURRENCY', 4, 1, 8));
    const delayMs = envInt('X_FOLLOWING_BATCH_DELAY_MS', 0, 0, 60000);

    // Decide backend: probe twitter-cli with the first user. If structurally
    // unavailable (null), switch the entire run to Jina fallback.
    let useTwitter = true;
    const ready = await reach.isReachReady('twitter', { signal }).catch(err => {
      signal?.throwIfAborted();
      if (err.name === 'AbortError') throw err;
      return true;
    });
    signal?.throwIfAborted();
    if (!ready) {
      useTwitter = false;
      console.log('  🐦 X Following: twitter backend not ready, using Jina fallback');
    } else {
      const probe = await this._fetchUserTimelineTwitter(users[0], perUser, signal, sampling);
      if (probe === null) {
        useTwitter = false;
        console.log('  🐦 X Following: twitter-cli unavailable (not installed / no auth), using Jina fallback');
      }
    }
    console.log(`  🐦 X Following: fetching ${users.length} users via ${useTwitter ? 'twitter-cli' : 'Jina Reader'}...`);

    const allItems = [];
    // Circuit breaker: when a backend is unreachable every request burns a
    // full timeout, so 442 users can stall the whole pipeline for tens of
    // minutes. Trip after N consecutive failures. On the twitter path, tripping
    // flips the run to the Jina fallback for the remaining users.
    const circuitThreshold = envInt('X_FOLLOWING_CIRCUIT_FAILURES', 8, 3, 100);
    let consecutiveFailures = 0;
    let circuitTripped = false;
    // Live backend selection — flipped in-flight when twitter-cli degrades.
    let backend = useTwitter ? 'twitter' : 'jina';

    const fetchOneTwitter = async (username) => {
      const posts = await this._fetchUserTimelineTwitter(username, perUser, signal, sampling);
      if (posts === null) {
        backend = 'jina';
        return [];
      }
      if (posts.length === 0) {
        // Empty result: could be a genuine empty timeline OR a transient
        // twitter-cli failure (EXIT_1 ClientTransaction, NOT_FOUND, etc.).
        // Track consecutive empties; if they pile up, twitter-cli has degraded
        // and we should switch the remaining users to Jina.
        consecutiveFailures++;
        if (backend === 'twitter' && consecutiveFailures >= circuitThreshold) {
          backend = 'jina';
          console.warn(`  🛑 X Following: twitter-cli degraded (${consecutiveFailures} consecutive empty/failure) — switching remaining users to Jina fallback`);
        }
      } else {
        consecutiveFailures = 0; // a success resets the breaker
      }
      return posts.map(p => this._twitterPostToItem(username, p));
    };

    const fetchOneJina = async (username) => {
      if (circuitTripped) return [];
      try {
        const posts = await this.fetchUserTimelineJina(username, 1, signal, sampling);
        consecutiveFailures = 0; // a success resets the breaker
        return posts.map(p => {
          const cleanedText = (p.text || '')
            .replace(/^Quote\s+/i, '')
            .replace(/\s+/g, ' ')
            .trim();
          const titleText = cleanedText.length > 110 ? cleanedText.slice(0, 107) + '…' : cleanedText;
          const title = titleText ? `@${username}: ${titleText}` : `@${username} posted`;
          return this.normalize({
            title,
            url: p.url,
            description: cleanedText,
            content: cleanedText,
            author: `@${username}`,
            publishedAt: p.isoDate,
            externalId: `x:${p.id}`,
            score: p.likes + p.retweets * 2 + p.views / 1000,
            sourcePayload: {
              tweetId: p.id,
              handle: username,
              backend: 'jina',
              dateLabel: p.dateLabel,
              views: p.views,
              likes: p.likes,
              retweets: p.retweets,
              replies: p.replies,
              xUrl: p.url,
            },
            popularity: { views: p.views, likes: p.likes, retweets: p.retweets, replies: p.replies },
          });
        });
      } catch (err) {
        signal?.throwIfAborted();
        if (sampling || err.name === 'AbortError') throw err;
        // D4: per-user network failures must not be silent — single failures
        // were previously swallowed (only the circuit-breaker threshold
        // logged anything), so log each one with the source name.
        console.error(`[x-following] timeline for ${username} failed:`, err.message);
        // Only network errors bubble out of fetchUserTimelineJina.
        consecutiveFailures++;
        if (consecutiveFailures >= circuitThreshold && !circuitTripped) {
          circuitTripped = true;
          console.warn(`  🛑 X Following: Jina unreachable — circuit breaker tripped after ${consecutiveFailures} consecutive network failures; skipping remaining users`);
        }
        return [];
      }
    };

    for (let i = 0; i < users.length; i += concurrency) {
      signal?.throwIfAborted();
      if (circuitTripped && backend === 'jina') break; // Jina fully down — abort
      const chunk = users.slice(i, i + concurrency);
      const batchBackend = backend;
      const fetchOne = batchBackend === 'twitter' ? fetchOneTwitter : fetchOneJina;
      const results = await Promise.all(chunk.map(fetchOne));
      signal?.throwIfAborted();
      if (batchBackend !== backend) consecutiveFailures = 0;
      for (const items of results) allItems.push(...items);
      if (limit !== undefined && allItems.length >= limit) return allItems.slice(0, limit);
      console.log(`  🐦 X Following: ${Math.min(i + chunk.length, users.length)}/${users.length} users, ${allItems.length} posts (${backend})`);
      if (i + concurrency < users.length && delayMs > 0) {
        await sleep(delayMs, undefined, { signal });
      }
    }

    if (circuitTripped) {
      console.warn(`  🛑 X Following: aborted early with ${allItems.length} posts (Jina unreachable)`);
    } else {
      console.log(`  🐦 X Following: ${allItems.length} posts from ${users.length} users`);
    }
    return allItems;
  }
}

module.exports = { XFollowingConnector };
