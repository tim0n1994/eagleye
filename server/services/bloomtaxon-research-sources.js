const fs = require('node:fs');
const { execFile } = require('node:child_process');
const cheerio = require('cheerio');
const { XMLParser } = require('fast-xml-parser');
const { fetchPublic } = require('./publishing-media');

const BEIJING_EDU = { label: 'Beijing Municipal Education Commission', url: 'https://jw.beijing.gov.cn/tzgg/',
  links: '.announce_list li a[href]', article: '#zoom, .TRS_UEDITOR, #NewsArticleContent, article', focus: ['beijing', 'pilot', 'research'] };
const BEIJING_SCIENCE = { label: 'Beijing Municipal Science and Technology Commission',
  url: 'https://kw.beijing.gov.cn/zwgk/tzgg/', links: '.list li a[href]',
  article: '.detailed-content, .TRS_UEDITOR, article', focus: ['beijing', 'funding', 'pilot', 'research'] };
const CODE_ORG = { label: 'CodeAI', url: 'https://code.org/en-US/about/news',
  focus: ['competitor'], links: 'main a[href*="/news/"]',
  card: '[class*="actionBlock-module__actionBlock"]', article: 'main', articleDate: 'main p' };
const DEFAULT_SOURCES = [BEIJING_EDU, BEIJING_SCIENCE, CODE_ORG];
const ACCEPT = 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml,text/xml';
const MAX_REQUESTS = 12;
const MAX_TIME = 50_000;
const xml = new XMLParser({ ignoreAttributes: false, processEntities: false, parseTagValue: false });

function normalize(value, limit = 12_000) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

function dayFrom(value) {
  const text = String(value || '');
  const named = text.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d\d\b/i);
  const match = text.match(/\b(20\d\d)[-/.年](\d{1,2})[-/.月](\d{1,2})(?=\D|$)/);
  if (!match && named && Number.isFinite(Date.parse(named[0] + ' UTC'))) {
    return new Date(Date.parse(named[0] + ' UTC')).toISOString().slice(0, 10);
  }
  if (!match) return null;
  const day = [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-');
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === day ? day : null;
}

function urlFor(value, source, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try { url = new URL(value, base); } catch { return null; }
  if (url.protocol !== 'https:' || url.host !== new URL(source.url).host || url.username || url.password
    || (source.path && !url.pathname.startsWith(source.path)) || url.href.length > 1800) return null;
  url.hash = '';
  for (const key of url.searchParams.keys()) {
    if (/^utm_|^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

function catalog(env = process.env) {
  const raw = env.EAGLEYE_BLOOMTAXON_SOURCES_FILE
    ? JSON.parse(fs.readFileSync(env.EAGLEYE_BLOOMTAXON_SOURCES_FILE, 'utf8').slice(0, 64_001)) : DEFAULT_SOURCES;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 18) throw new Error('invalid_source_catalog');
  return raw.map(source => {
    const url = new URL(source.url);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !source.label
      || !Array.isArray(source.focus) || !urlFor(url.href, source)) throw new Error('invalid_source_catalog');
    return { ...source, label: normalize(source.label, 100), url: url.href };
  });
}

function fetchDocuments(fetcher = fetchPublic) {
  let count = 0;
  const deadline = Date.now() + MAX_TIME;
  const pending = new Map();
  async function get(url, source, accept = ACCEPT) {
    const safe = urlFor(url, source);
    if (!safe) throw new Error('unapproved_origin');
    if (pending.has(safe)) return pending.get(safe);
    const left = deadline - Date.now();
    if (count >= MAX_REQUESTS || left < 1000) throw new Error('request_budget');
    count++;
    const result = fetcher(safe, {
      maxBytes: 1_500_000, timeoutMs: Math.min(7000, left), accept, allowUrl: next => !!urlFor(next.href, source),
    }).then(response => {
      if (!urlFor(response.url, source)) throw new Error('unapproved_origin');
      return response;
    });
    pending.set(safe, result);
    return result;
  }
  return { get, count: () => count };
}

function asArray(value) { return value ? [value].flat() : []; }
function feedEntries(body, source, base) {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) return [];
  const parsed = xml.parse(body);
  return [...asArray(parsed.rss?.channel?.item), ...asArray(parsed.feed?.entry)].slice(0, 80).map(item => {
    const link = asArray(item.link).find(value => typeof value === 'string' || !value?.['@_rel'] || value['@_rel'] === 'alternate');
    const rawDate = item.pubDate || item.published || item.updated || '';
    const instant = Date.parse(rawDate);
    return {
      url: urlFor(typeof link === 'string' ? link : link?.['@_href'], source, base),
      title: normalize(item.title?.['#text'] || item.title, 240),
      date: dayFrom(rawDate) || (Number.isFinite(instant) ? new Date(instant).toISOString().slice(0, 10) : null),
    };
  }).filter(item => item.url && item.title);
}

function indexEntries(response, source) {
  const body = response.buffer.toString('utf8');
  if (source.feed || /(?:rss|atom|xml)/i.test(response.contentType || '') && !/html/i.test(response.contentType)) {
    return feedEntries(body, source, response.url);
  }
  return htmlLinks(cheerio.load(body), source.links || 'main a[href], article a[href]', source, response.url);
}

function htmlLinks($, selector, source, base, attachments = false) {
  const seen = new Set();
  return $(selector).toArray().slice(0, 220).flatMap(element => {
    const a = $(element);
    const url = urlFor(a.attr('href'), source, base);
    const context = a.closest(source.card || 'li, article, tr');
    const title = normalize(a.attr('title') || (source.card ? context.find('h2,h3,h4').first().text() : '') || a.text(), 240);
    if (!url || !title || seen.has(url) || url === base
      || /\.(?:docx?|xlsx?|zip|rar|jpe?g|png)(?:[?#]|$)/i.test(url)
      || (!attachments && /\.pdf(?:[?#]|$)/i.test(url))) return [];
    seen.add(url);
    const cardDate = source.card ? context.find('p').toArray().map(node => $(node).text().trim())
      .find(text => text.length <= 26 && dayFrom(text)) : null;
    const date = dayFrom(context.find('time').attr('datetime') || cardDate || context.text())
      || dayFrom(a.attr('data-date'));
    return [{ url, title, date }];
  });
}

const FOCUS_TERMS = {
  beijing: /人工智能|科技教育|科创|青少年|中小学|北京市|beijing|AI education/i,
  funding: /资助|基金|申报|征集|揭榜|拟立项|专项|fund|grant|proposal/i,
  pilot: /试点|合作|中小学|学校|场馆|青少年|pilot|school|museum/i,
  research: /课题|实验室|科研|研究|science fair|research|lab\b/i,
  competitor: /launch|product|curriculum|course|pricing|platform|pilot|价格|课程|平台|发布/i,
};

function rank(text, topic) {
  const words = (topic.topic + ' ' + topic.scope).toLowerCase().match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu) || [];
  const lower = text.toLowerCase();
  const exact = words.filter(word => lower.includes(word)).length;
  const contextual = ['beijing','funding','pilot','research','competitor']
    .filter(focus => FOCUS_TERMS[focus].test(text)).length;
  return exact * 5 + contextual + (FOCUS_TERMS[topic.focus].test(text) ? 4 : 0);
}

async function searxCandidates(topic, sources, get, endpoint) {
  if (!endpoint) return [];
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('invalid_search_adapter');
  const query = topic.topic + ' ' + topic.scope + ' ' + {
    beijing: '北京 中小学 人工智能', funding: '资助 申报 资格 截止', pilot: '学校 场馆 合作 试点 招募',
    research: '研究 课题 科研 青少年', competitor: 'product pricing curriculum channels',
  }[topic.focus];
  url.search = new URLSearchParams({ q: query.trim(), format: 'json', time_range: 'month' }).toString();
  const response = await get(url.href, { url: endpoint, path: new URL(endpoint).pathname }, 'application/json');
  const results = JSON.parse(response.buffer.toString('utf8')).results;
  if (!Array.isArray(results)) throw new Error('invalid_search_response');
  return results.slice(0, 25).flatMap(result => {
    const source = sources.find(value => urlFor(result.url, value));
    if (!source) return [];
    return [{ url: urlFor(result.url, source), title: normalize(result.title, 240), date: null, source, index: null }];
  });
}

async function findCandidates(topic, previous, env, get, currentDay, checkBefore = Infinity) {
  const sources = catalog(env);
  const selected = sources.filter(source => source.focus.includes(topic.focus)).slice(0, 4);
  const results = await Promise.allSettled(selected.map(async source => {
    const found = await get(source.url, source);
    const items = indexEntries(found, source);
    if (!items.length) throw new Error('directory_unreadable');
    return items.map(item => ({ ...item, source, index: { url: found.url, title: item.title, date: item.date } }));
  }));
  const coverage = results.map((result, i) => ({ source: selected[i].label, state: result.status === 'fulfilled' ? 'checked' : 'unavailable' }));
  let search = [];
  if (env.EAGLEYE_BLOOMTAXON_SEARXNG_URL) {
    try {
      search = await searxCandidates(topic, sources, get, env.EAGLEYE_BLOOMTAXON_SEARXNG_URL);
      coverage.push({ source: 'Configured web search', state: 'checked' });
    } catch {
      coverage.push({ source: 'Configured web search', state: 'unavailable' });
    }
  }
  const candidates = [...results.flatMap(row => row.status === 'fulfilled' ? row.value : []), ...search];
  const lastCheck = new Map(previous.map(item => [item.url, item.checked_at]));
  const seen = new Set();
  const fresh = candidates.filter(item => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return !lastCheck.has(item.url) && rank(item.title, topic) >= 4 && (!item.date || currentDay >= item.date
      && (Date.parse(currentDay) - Date.parse(item.date)) <= 7 * 86_400_000);
  }).sort((a, b) => rank(b.title, topic) - rank(a.title, topic) || String(b.date || '').localeCompare(a.date || ''));
  const tracked = previous.filter(item => item.checked_at <= checkBefore).flatMap(item => {
    const source = sources.find(value => urlFor(item.url, value));
    if (!source) return [];
    return [{ ...JSON.parse(item.discovery), url: item.url, source }];
  });
  const queued = [...fresh.slice(0, 2), ...tracked, ...fresh.slice(2)].slice(0, 3);
  return { candidates: queued, coverage };
}

function extractArticle(response, source) {
  if (!/html/i.test(response.contentType || '')) throw new Error('unreadable_article');
  const $ = cheerio.load(response.buffer.toString('utf8'));
  const meta = key => $('meta').filter((_, node) => ($(node).attr('name') || $(node).attr('property') || '').toLowerCase() === key)
    .first().attr('content');
  const title = normalize(meta('articletitle') || meta('og:title') || $('h1').first().text(), 240);
  const statedDate = source.articleDate
    ? $(source.articleDate).toArray().slice(0, 20).map(node => $(node).text().trim()).find(text => text.length <= 26 && dayFrom(text)) : null;
  const published = dayFrom(meta('pubdate') || meta('article:published_time') || meta('datepublished')
    || $('time[datetime]').first().attr('datetime') || statedDate);
  const updated = dayFrom(meta('article:modified_time') || meta('datemodified'));
  const article = $(source.article || 'article, main, .TRS_Editor, .TRS_UEDITOR, .article-content').first();
  const links = htmlLinks($, article.length && article.attr('id') ? '#' + article.attr('id') + ' a[href]'
    : 'article a[href], main a[href], .TRS_Editor a[href], .TRS_UEDITOR a[href], .detailed-content a[href]',
  source, response.url, true);
  article.find('script,style,noscript,iframe,nav,svg,form,footer').remove();
  // Omit incidental contact details when sending official evidence to the model.
  const body = normalize(article.text().replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email omitted]')
    .replace(/\b0\d{2,3}-\d{7,8}\b/g, '[phone omitted]'));
  const origin = normalize(meta('contentsource') || meta('source') || '', 200);
  if (!title || !body || !published) throw new Error('missing_primary_evidence');
  const canonical = urlFor($('link[rel=canonical]').attr('href'), source, response.url);
  return { url: canonical || response.url, title, body, published, updated, origin, links };
}

function extractPdfDetail(buffer) {
  return new Promise((resolve, reject) => {
    const child = execFile('pdftotext', ['-f', '1', '-l', '4', '-layout', '-', '-'], {
      env: { PATH: process.env.PATH, LC_ALL: 'C.UTF-8' }, timeout: 5000, maxBuffer: 96 * 1024,
    }, (error, stdout) => {
      const body = normalize(stdout);
      if (error || !body) reject(new Error('unreadable_official_pdf'));
      else resolve(body);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(buffer);
  });
}

module.exports = { catalog, fetchDocuments, findCandidates, extractArticle, extractPdfDetail, dayFrom, normalize, rank };
