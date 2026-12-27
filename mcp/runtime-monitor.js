/**
 * Optional local monitor evidence. The operator chooses one file via environment;
 * MCP callers cannot choose a path. Only fixed issue and warning codes and allowlisted metrics leave
 * this boundary: no source paths, exception messages, configuration or raw state.
 */
const fs = require('node:fs');

const MAX_BYTES = 65536;
const MAX_AGE_SECONDS = 90 * 60;
const COUNTERS = ['items_total', 'items_24h', 'valid_items_24h', 'summaries_total',
  'enrich_pending', 'enrich_exhausted_24h', 'outbox_pending', 'kg_pending',
  'active_jobs', 'jobs_stuck_6h', 'pipeline_failed_stages', 'cloud_runs_24h', 'cloud_degraded_24h',
  'cloud_unresolved_24h', 'cloud_unexplained_24h', 'cloud_zero_72h', 'cloud_unchanged_72h',
  'cloud_unexplained_72h', 'cloud_digest_findings_72h',
  'cloud_uncovered_24h', 'cloud_pending_rechecks', 'cloud_recent_explained',
  'directory_checks_stale', 'directory_reviews_overdue',
  'for_you_items', 'for_you_scored', 'for_you_pending', 'for_you_returned'];
const WORKLOAD_COUNTS = ['eligible', 'missing_features', 'missing_embeddings', 'missing_topic_vectors',
  'missing_dynamic_assignments', 'missing_topics', 'pending', 'ready'];
const SIMPLE_ISSUES = new Set(['disk_free_below_10gib', 'pipeline_no_completion_36h',
  'collection_scheduler_disabled', 'collection_widespread_failure', 'digest_no_completion_36h',
  'pipeline_incomplete', 'pipeline_failed_without_successful_resume', 'no_new_items_48h',
  'outbox_undispatched_2h', 'jobs_stuck_6h', 'enrich_backlog_stalled_6h',
  'kg_backlog_stalled_6h', 'kg_workload_unavailable', 'kg_snapshot_stale', 'snapshot_not_masked', 'snapshot_timer_active',
  'snapshot_state_unknown', 'authenticated_health_failed', 'monitor_state_unreadable',
  'for_you_api_failed', 'for_you_metrics_unavailable', 'for_you_ranked_feed_unavailable', 'for_you_empty_with_scores',
  'for_you_backfill_failed_twice', 'for_you_backlog_stalled_2h']);
const UNITS = {
  'argus-eagleye.service': 'app',
  'argus-eagleye-drain.timer': 'enrichment_timer',
  'argus-eagleye-outbox-drain.timer': 'outbox_timer',
  'argus-eagleye-kg-drain.timer': 'kg_timer',
  'argus-eagleye-x-following.timer': 'x_timer',
};
const SOURCES = { reddit: 'reddit', 'x-following': 'x' };
const WARNING_PREFIX_CODES = [
  ['pipeline_degraded:fetch:', 'pipeline_degraded_fetch'],
  ['pipeline_degraded:translate:', 'pipeline_degraded_translate'],
];

function issueCode(value) {
  if (SIMPLE_ISSUES.has(value)) return value;
  const [kind, detail, reason] = value.split(':');
  // The independent scheduler includes source slugs. Project them to fixed
  // codes only, just like the allowlisted unit names below.
  if (kind === 'collection_overdue' && detail) return 'collection_overdue';
  if (kind === 'source_error' && detail && reason) {
    return reason === 'partial' ? 'source_partial' : 'source_error';
  }
  if (['inactive', 'unknown'].includes(kind) && Object.hasOwn(UNITS, detail)) {
    return UNITS[detail] + '_' + kind;
  }
  if (['source_missing', 'source_no_success_48h'].includes(kind)
      && Object.hasOwn(SOURCES, detail)) return SOURCES[detail] + '_' + kind;
  if (['monitor_check_failed', 'monitor_state_write_failed'].includes(kind)) return kind;
  return 'unrecognized_monitor_issue';
}

function warningCode(value) {
  if (value.startsWith('source_error:')) return issueCode(value);
  if (value.startsWith('source_repeated:')) return 'source_repeated';
  if (value.startsWith('source_fallback:')) return 'source_fallback';
  if (value.startsWith('cloud_source_failed:')) return 'cloud_source_failed';
  if (['cloud_no_reports_24h', 'cloud_degraded_24h', 'cloud_no_events_72h', 'cloud_stale_4h',
    'directory_check_stale', 'directory_review_overdue'].includes(value)) return value;
  for (const [prefix, code] of WARNING_PREFIX_CODES) {
    if (value.startsWith(prefix)) return code;
  }
  return 'unrecognized_monitor_warning';
}

function timestamp(value) {
  if (typeof value !== 'string'
      || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) return null;
  const zoned = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z';
  const milliseconds = Date.parse(zoned);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

function readRuntimeMonitor({ file = process.env.EAGLEYE_MCP_MONITOR_PATH, now = Date.now() } = {}) {
  if (!file?.trim()) return { status: 'not_configured' };
  let fd;
  let state;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) return { status: 'unavailable', reason: 'invalid_file' };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_BYTES) return { status: 'unavailable', reason: 'invalid_file' };
    state = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
  } catch {
    return { status: 'unavailable', reason: 'unreadable_state' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const checkedAt = timestamp(state?.checked_at);
  if (!checkedAt || !Array.isArray(state?.issues) || state.issues.length > 100
      || !state.issues.every(value => typeof value === 'string')
      || !state.metrics || typeof state.metrics !== 'object' || Array.isArray(state.metrics)) {
    return { status: 'unavailable', reason: 'invalid_state' };
  }
  if (state.warnings !== undefined && (!Array.isArray(state.warnings) || state.warnings.length > 100
      || !state.warnings.every(value => typeof value === 'string'))) {
    return { status: 'unavailable', reason: 'invalid_state' };
  }
  const ageSeconds = Math.floor((now - Date.parse(checkedAt)) / 1000);
  if (ageSeconds < -300) return { status: 'unavailable', reason: 'future_timestamp' };
  const issues = [...new Set(state.issues.map(issueCode))].sort();
  const warnings = [...new Set((state.warnings ?? []).map(warningCode))].sort();
  const metrics = {};
  for (const key of COUNTERS) {
    const value = state.metrics[key];
    if (Number.isSafeInteger(value) && value >= 0) metrics[key] = value;
  }
  for (const key of ['cloud_no_events_72h', 'cloud_research_active_72h']) {
    if (typeof state.metrics[key] === 'boolean') metrics[key] = state.metrics[key];
  }
  for (const key of ['cloud_independent_coverage', 'cloud_overdue_rechecks']) {
    if (Array.isArray(state.metrics[key])) metrics[key] = state.metrics[key].length;
  }
  if (Object.hasOwn(state.metrics, 'kg_workload')) {
    const workload = state.metrics.kg_workload;
    if (workload && ['hash', 'fastembed', 'auto'].includes(workload.backend)
        && WORKLOAD_COUNTS.every(key => Number.isSafeInteger(workload[key]) && workload[key] >= 0)
        && workload.pending + workload.ready === workload.eligible
        && workload.pending === metrics.kg_pending) {
      metrics.kg_workload = { backend: workload.backend };
      for (const key of WORKLOAD_COUNTS) metrics.kg_workload[key] = workload[key];
    } else {
      metrics.kg_workload = null;
      if (!issues.includes('kg_workload_unavailable')) issues.push('kg_workload_unavailable');
    }
  }
  if (['scored', 'recent', 'empty'].includes(state.metrics.for_you_ranking_mode)) {
    metrics.for_you_ranking_mode = state.metrics.for_you_ranking_mode;
  }
  const free = state.metrics.free_gib;
  if (Number.isFinite(free) && free >= 0) metrics.free_gib = Math.round(free * 100) / 100;
  for (const key of ['pipeline_completed_at', 'pipeline_failed_at', 'latest_item', 'outbox_oldest',
    'for_you_latest_score_at', 'for_you_last_backfill_at', 'cloud_last_event', 'cloud_last_run', 'kg_snapshot_at']) {
    metrics[key] = timestamp(state.metrics[key]);
  }
  if (typeof state.metrics.pipeline_stages_complete === 'boolean') {
    metrics.pipeline_stages_complete = state.metrics.pipeline_stages_complete;
  }
  if (['free_gib', 'outbox_pending', 'kg_pending', 'enrich_pending'].some(key => metrics[key] === undefined)) {
    issues.push('monitor_metrics_incomplete');
  }
  const stale = ageSeconds > MAX_AGE_SECONDS;
  const degraded = issues.length > 0 || warnings.length > 0;
  return {
    status: stale ? 'stale' : degraded ? 'degraded' : 'ok',
    checked_at: checkedAt,
    age_seconds: Math.max(0, ageSeconds),
    max_age_seconds: MAX_AGE_SECONDS,
    issues,
    warnings,
    metrics,
  };
}

module.exports = { readRuntimeMonitor };
