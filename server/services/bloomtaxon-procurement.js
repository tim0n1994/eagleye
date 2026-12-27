'use strict';

const https = require('node:https');
const { setTimeout: wait } = require('node:timers/promises');
const { load } = require('./html');

const DIRECTORIES = new Map([['bj-procurement', 'jyxxcggg'], ['bj-awards', 'jyxxzbjggg']]);
const ORIGIN = 'https://ggzyfw.beijing.gov.cn';
const DAY = 86400000;
const MAX_PAGES = 200;
const MAX_BYTES = 384 * 1024;
const DEADLINE_MS = 120000;
const RELEVANT = /科技教育|科技创新|科技类课程|科技课程|科技社团|青少年|社区青年汇|中小学生实践活动|科学教育|科学课|课后服务|校外教育|社会大课堂|创客|科普教育|馆校|科技馆|人工智能|机器人|编程|研学|冬令营|夏令营|(?:中学|小学|学校).{0,18}(?:课程|科创|实验教学)/;
const FACILITIES = /餐饮|食材|食堂|安保|保安|保洁|物业|消防|保温|建筑工程|装修|电梯|会议服务|审计服务/;

function beijingDay(time) {
  return new Date(time + 8 * 3600000).toISOString().slice(0, 10);
}

async function readPage(directory, page, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('procurement_deadline');
  const url = ORIGIN + '/' + directory + '/' + (page === 1 ? '' : 'index_' + page + '.html');
  const signal = AbortSignal.timeout(Math.min(8000, remaining));
  const res = await new Promise((resolve, reject) => {
    https.get(url, { agent:false, signal, headers:{ Accept:'text/html' } }, resolve).once('error', reject);
  });
  if (res.statusCode !== 200 || !/^text\/html\b/i.test(res.headers['content-type'] || '')) {
    res.destroy();
    throw new Error('procurement_http_' + res.statusCode);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('procurement_page_too_large');
    chunks.push(chunk);
  }
  const $ = load(Buffer.concat(chunks).toString('utf8'));
  const pager = /^共\s*(\d+)\s*条记录\s*(\d+)\s*\/\s*(\d+)\s*页$/.exec($('#cmsContent .pages-list a').first().text().trim());
  if (!pager || Number(pager[2]) !== page) throw new Error('procurement_pagination');
  const total = Number(pager[1]);
  const pages = Number(pager[3]);
  const rows = $('#cmsContent .article-listjy2 li').toArray();
  if (pages !== Math.ceil(total / 10) || page > pages || rows.length !== Math.min(10, total - (page - 1) * 10)) {
    throw new Error('procurement_incomplete_page');
  }
  const entries = rows.map(row => {
    const link = $(row).find('a.divtitlejy');
    const path = link.attr('href');
    const day = $(row).find('.list-times1').text().trim();
    const title = link.attr('title')?.trim();
    const route = /^\/(\w+)\/(\d{8})\/\d+\.html$/.exec(path || '');
    if (link.length !== 1 || !title || title.length > 500 || route?.[1] !== directory
      || !/^\d{4}-\d\d-\d\d$/.test(day) || route[2] !== day.replaceAll('-', '')) {
      throw new Error('procurement_invalid_record');
    }
    return { day, title, url:ORIGIN + path };
  });
  return { total, pages, entries };
}

async function procurementPage(id, previous = {}) {
  const directory = DIRECTORIES.get(id);
  if (!directory) throw new Error('unknown_procurement_directory');
  const now = Date.now();
  const deadline = now + DEADLINE_MS;
  const today = beijingDay(now);
  const earliest = beijingDay(now - 6 * DAY);
  // A deleted or expired cursor can be rebuilt from the full retained week.
  const windowStart = previous?.head ? earliest : beijingDay(now - 4 * DAY);
  const seen = new Set();
  const candidates = new Map();
  let head, total, overlapPage;
  let lastDay = today;
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await wait(120);
    const result = await readPage(directory, page, deadline);
    if (page === 1) {
      head = result.entries[0].url;
      total = result.total;
    }
    if (result.total !== total) throw new Error('procurement_directory_changed');
    for (const row of result.entries) {
      if (row.day > lastDay || seen.has(row.url)) throw new Error('procurement_unstable_order');
      seen.add(row.url);
      lastDay = row.day;
      if (row.url === previous?.head) overlapPage = page + 1;
      if (row.day >= windowStart && RELEVANT.test(row.title) && !FACILITIES.test(row.title)) {
        candidates.set(row.url, row);
      }
    }
    const exhausted = page === result.pages;
    const foundPrevious = overlapPage !== undefined;
    if (exhausted && !foundPrevious && lastDay > windowStart) throw new Error('procurement_archive_too_short');
    if (page === overlapPage || lastDay < windowStart || exhausted) {
      if (foundPrevious && (page === overlapPage || exhausted)) {
        for (const row of previous.entries || []) {
          if (row?.day >= earliest && row.day <= today && typeof row.url === 'string'
              && row.url.startsWith(ORIGIN + '/' + directory + '/')
              && !seen.has(row.url)) candidates.set(row.url, row);
        }
      }
      const entries = [...candidates.values()].sort((a, b) => b.day.localeCompare(a.day));
      return { head, entries, scanned:seen.size };
    }
  }
  throw new Error('procurement_scan_page_limit');
}

module.exports = { procurementPage };
