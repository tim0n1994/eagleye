'use strict';

const { zeroReasons, sourceRecovery, failureReasons } = require('./bloomtaxon-producer');
const directoryIds = sourceRecovery.sources.map(source => source.id);

function invalid(field) {
  throw new TypeError('Invalid ' + field);
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  return value;
}

function list(value, field, min, max) {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid(field);
  return value;
}

// C0 controls other than tab, line feed and carriage return, plus DEL.
function hasControlCharacters(value) {
  return Array.from(value).some(char => {
    const code = char.codePointAt(0);
    return code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d);
  });
}

function text(value, field, limit) {
  if (typeof value !== 'string' || value.length > limit || !value.trim()
    || hasControlCharacters(value)) invalid(field);
  return value.trim();
}

function id(value, field) {
  if (typeof value !== 'string' || !/^[!-~]{1,128}$/u.test(value)) invalid(field);
  return value;
}

function choice(value, field, allowed) {
  if (!allowed.includes(value)) invalid(field);
  return value;
}

function count(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

function calendarDay(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) invalid(field);
  const time = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalid(field);
  return value;
}

function instant(value, field) {
  if (typeof value !== 'string' || value.length > 35) invalid(field);
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (!match) invalid(field);
  calendarDay(match[1], field);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) invalid(field);
  return time;
}

function deadline(entry) {
  const { at, label } = object(entry, 'deadline');
  const stage = text(label, 'deadline.label', 160);
  if (typeof at === 'string' && at.length === 10) {
    const day = calendarDay(at, 'deadline.at');
    return { value: day, day, until: null, display: day + ' · ' + stage };
  }
  const until = instant(at, 'deadline.at');
  const local = new Date(until + 8 * 3600_000).toISOString();
  const day = local.slice(0, 10);
  const time = local.slice(11, local.slice(17, 23) === '00.000' ? 16 : 19);
  const value = day + ' ' + time + ' 北京时间';
  return { value, day, until, display: value + ' · ' + stage };
}

function evidenceItem(entry) {
  const source = object(entry, 'evidence');
  const url = text(source.url, 'evidence.url', 2048);
  if (!/^https?:\/\//i.test(url) || /[\s\\]/u.test(url)) invalid('evidence.url');
  const parsed = new URL(url);
  if (!parsed.hostname || parsed.username || parsed.password) invalid('evidence.url');
  return { url: parsed.href, label: text(source.label, 'evidence.label', 200),
    quote: text(source.quote, 'evidence.quote', 2400) };
}

function finding(entry) {
  const item = object(entry, 'finding');
  const lane = choice(item.category, 'category', ['policy','school','pilot','funding','competitor','learning','partner','research']);
  const evidence = list(item.evidence, 'evidence', 1, 4).map(evidenceItem);
  const sources = [...new Map(evidence.map(({ url, label }) => [url, { url, label }])).values()];
  const card = { event_id: id(item.event_id, 'event_id'), lane, title: text(item.title, 'title', 300),
    facts: text(item.facts, 'facts', 3200), impact: text(item.impact, 'impact', 1600),
    next: text(item.next_action, 'next_action', 1600), gap: text(item.uncertainty, 'uncertainty', 1600),
    priority: choice(item.priority, 'priority', ['act','watch','benchmark']), evidence, sources,
    deadlines: item.deadlines === undefined ? [] : list(item.deadlines, 'deadlines', 0, 6).map(deadline) };
  if (item.official_date !== undefined) card.official_date = calendarDay(item.official_date, 'official_date');
  if (item.freshness !== undefined) card.freshness = choice(item.freshness, 'freshness', ['development','standing','past_example']);
  if (item.change_type !== undefined) card.change_type = choice(item.change_type, 'change_type', ['new','update','correction','closed']);
  if (item.market !== undefined) {
    card.market = choice(item.market, 'market', ['china','international','mixed']);
    sources[0].market = card.market;
  }
  if (item.opportunity !== undefined) {
    const allowed = lane === 'policy' ? ['registration','venue'] : lane === 'school' ? ['school_policy','school_call'] : [];
    card.opportunity = choice(item.opportunity, 'opportunity', allowed);
  }
  for (const key of ['eligibility','support','access']) {
    if (item[key] !== undefined) card[key] = text(item[key], key, 1600);
  }
  return card;
}

function normalizeRun(entry, now) {
  const input = object(entry, 'run');
  const finished = instant(input.finished_at, 'finished_at');
  if (finished > now + 300_000) invalid('finished_at');
  const status = choice(input.status, 'status', ['ok','partial','failed']);
  const failedSources = input.failed_sources === undefined ? []
    : list(input.failed_sources, 'failed_sources', 0, 64).map(label => text(label, 'failed_sources', 120));
  const checks = input.source_checks === undefined ? undefined :
    list(input.source_checks, 'source_checks', 0, directoryIds.length).map(entry => {
      const check = object(entry, 'source_check');
      if (check.failure_reason !== undefined && check.status !== 'failed') invalid('source_check.failure_reason');
      return { id: choice(check.id, 'source_check.id', directoryIds),
        status: choice(check.status, 'source_check.status', ['ok', 'failed']),
        failure_reason: check.failure_reason === undefined ? undefined
          : choice(check.failure_reason, 'source_check.failure_reason', failureReasons),
        listed: count(check.listed, 'source_check.listed'),
        latest_date: check.latest_date === undefined ? undefined : calendarDay(check.latest_date, 'source_check.latest_date') };
    });
  if (checks && (checks.filter(check => check.status === 'ok').length > input.sources_checked ||
      new Set(checks.map(check => check.id)).size !== checks.length ||
      (status === 'ok' && checks.some(check => check.status === 'failed')))) invalid('source_checks');
  const zeroReason = input.zero_reason === undefined ? undefined : choice(input.zero_reason, 'zero_reason', zeroReasons);
  if (zeroReason && input.new_events !== 0) invalid('zero_reason');
  if (status === 'ok' && failedSources.length) invalid('failed_sources');
  if (input.handover !== undefined && (input.handover !== 'sage-v1' || status !== 'ok'
    || !input.sources_checked || finished < now - 4 * 3600_000)) invalid('handover');
  return { run_id: id(input.run_id, 'run_id'), status, finished_at: finished,
    handover: input.handover,
    source_checks: checks, zero_reason: zeroReason,
    sources_checked: count(input.sources_checked, 'sources_checked'), failed_sources: failedSources,
    new_events: count(input.new_events, 'new_events') };
}

function normalizeResearch(payload, now = Date.now()) {
  object(payload, 'payload');
  const findings = payload.findings === undefined ? [] : list(payload.findings, 'findings', 1, 8).map(finding);
  if (new Set(findings.map(card => card.event_id)).size !== findings.length) invalid('duplicate event_id');
  return { findings, run: payload.run === undefined ? null : normalizeRun(payload.run, now) };
}

module.exports = { normalizeResearch };
