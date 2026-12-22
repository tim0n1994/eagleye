'use strict';

const { createHash } = require('node:crypto');
const { beijingDay } = require('./bloomtaxon-edition');

const path = '/api/bloomtaxon/weekly-research';
const limit = 192 * 1024;

function requireField(ok, field) {
  if (!ok) throw new TypeError('Invalid ' + field);
}

function week(value) {
  const date = new Date(value + 'T00:00:00Z');
  requireField(typeof value === 'string' && /^20\d\d-\d\d-\d\d$/.test(value) &&
    date.getUTCDay() === 0 && date.toISOString().slice(0, 10) === value, 'week_end');
  return value;
}

function text(value, max, field) {
  requireField(typeof value === 'string' && value.trim() && value.length <= max &&
    !/(?![\t\r\n])\p{Cc}|\bBearer\s+[A-Za-z0-9_-]{24,}|sandbox:\/|file:\/\/|\/home\/jc\/|[?&](?:token|access_token|password|api_key|signature)=/iu.test(value), field);
  return value.trim().replace(/\r\n/g, '\n');
}

function source(value) {
  const url = new URL(text(value, 2048, 'url'));
  const host = url.hostname.replace(/\.$/, '');
  requireField(url.protocol === 'https:' && host.includes('.') && !url.username && !url.password &&
    !/(^|[.-])mcp([.-]|$)|\.(localhost|local|internal|lan|home|arpa|invalid|test|onion)$|^[\d.]+$/i.test(host) &&
    ![...url.searchParams.keys()].some(key => /token|secret|auth|password|credential|signature|^sig$|^(api[-_]?)?key$/i.test(key)), 'public URL');
  return url.href;
}

function normalize(data) {
  const week_end = week(data?.week_end);
  const revision = data.revision;
  requireField(week_end <= beijingDay(Date.now()), 'future issue');
  requireField(Number.isInteger(revision) && revision >= 1 && revision <= 99, 'revision');
  requireField(revision === 1 ? data.supersedes === undefined :
    typeof data.supersedes === 'string' && /^[a-f0-9]{64}$/.test(data.supersedes), 'supersedes');
  const summary = text(data.summary, 1200, 'summary');
  const report = text(data.report, 48000, 'report');
  requireField(Array.isArray(data.findings) && data.findings.length <= 40, 'findings');
  const ids = new Set();
  const findings = data.findings.map(item => {
    const topic_id = text(item?.topic_id, 100, 'topic_id');
    requireField(/^[a-zA-Z0-9._:/-]+$/.test(topic_id) && !ids.has(topic_id), 'topic_id');
    ids.add(topic_id);
    requireField(Array.isArray(item.urls) && item.urls.length >= 1 && item.urls.length <= 6, 'urls');
    const refs = item.related_ids === undefined ? [] : item.related_ids;
    requireField(Array.isArray(refs) && refs.length <= 12, 'related_ids');
    return { topic_id, title: text(item.title, 240, 'title'), delta: text(item.delta, 1600, 'delta'),
      urls: [...new Set(item.urls.map(source))], related_ids: [...new Set(refs.map(id => text(id, 160, 'related_id')))] };
  });
  return { week_end, revision, summary, report, findings, supersedes: data.supersedes };
}

function publish(db, input) {
  const data = normalize(input);
  const { week_end, revision, summary, report, findings } = data;
  const sha256 = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const key = 'weekly:' + week_end + ':v' + revision;
  return db.transaction(() => {
    const existing = db.prepare('SELECT seq,sha256 FROM bloomtaxon_weekly WHERE week_end=? AND revision=?').get(week_end, revision);
    if (existing) {
      if (existing.sha256 !== sha256) return { status: 'conflict', key };
      return { status: 'already_present', key, week_end, revision, seq: existing.seq, sha256 };
    }
    const last = db.prepare('SELECT revision,sha256 FROM bloomtaxon_weekly WHERE week_end=? ORDER BY revision DESC LIMIT 1').get(week_end);
    if (revision !== (last?.revision ?? 0) + 1 || data.supersedes !== last?.sha256) return { status: 'conflict', key };
    const result = db.prepare('INSERT INTO bloomtaxon_weekly(week_end,revision,sha256,summary,report,findings) VALUES (?,?,?,?,?,?)')
      .run(week_end,revision,sha256,summary,report,JSON.stringify(findings));
    return { status: 'created', key, week_end, revision, seq: result.lastInsertRowid, sha256 };
  }).immediate();
}

function latest(db) {
  const row = db.prepare('SELECT seq,week_end,revision,summary FROM bloomtaxon_weekly ORDER BY seq DESC LIMIT 1').get();
  if (row) return { ...row, id: 'bt:education:' + row.week_end };
}

function read(db, query) {
  if (query.week_end !== undefined) {
    const body = query.view === 'findings' ? '' : ',report';
    const row = db.prepare('SELECT seq,week_end,revision,sha256,received_at,summary,findings' + body + ' FROM bloomtaxon_weekly ' +
      'WHERE week_end=? ORDER BY revision DESC LIMIT 1').get(week(query.week_end));
    return row ? { ...row, findings: JSON.parse(row.findings) } : null;
  }
  const after = query.after ?? '0';
  requireField(typeof after === 'string' && /^\d{1,15}$/.test(after), 'after');
  // Cursor reflects arrival order, including late corrections to older weeks.
  const rows = db.prepare('SELECT seq,week_end,revision,sha256,received_at,summary,findings FROM bloomtaxon_weekly w ' +
    'WHERE seq>? AND NOT EXISTS (SELECT 1 FROM bloomtaxon_weekly n WHERE n.week_end=w.week_end AND n.revision>w.revision) ' +
    'ORDER BY seq LIMIT 9').all(Number(after));
  const issues = rows.slice(0, 8).map(({ findings, ...r }) => ({
    ...r, id: 'bt:education:' + r.week_end, topics: JSON.parse(findings).map(f => ({ topic_id:f.topic_id, title:f.title })),
  }));
  return { issues, next_cursor: issues.at(-1)?.seq ?? Number(after), has_more: rows.length > 8 };
}

function notice(db, cursor) {
  const last = latest(db);
  if (!last || cursor === last.seq) return undefined;
  return { to: 'Sage', version: 'weekly-v1', seq: last.seq, week_end: last.week_end, revision: last.revision,
    contract: '/api/bloomtaxon/producer-contract',
    message: 'JC 已授权读取创新教育周报。若 seq 超过共享记录游标，用现有私有投递凭据同站 GET ' +
      path + '?after=已读序号（首次 0），再按 ?week_end=周日日期&view=findings 取结论和原文链接。快讯和晨报复用同一份云端记录。' +
      '已读后在投递顶层传 weekly_cursor 数字。仅复查会改变决策的缺口，不把旧结论重发为新情报。' };
}

module.exports = { path, limit, publish, latest, read, notice };
