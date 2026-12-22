const fs = require('node:fs');
const { execFile } = require('node:child_process');
const cheerio = require('cheerio');
const { XMLParser } = require('fast-xml-parser');
const { fetchPublic } = require('./publishing-media');
const policies = require('./bloomtaxon-policy-sources');
const schools = require('./bloomtaxon-school-sources');

const BEIJING_EDU = { label: 'Beijing Municipal Education Commission', url: 'https://jw.beijing.gov.cn/tzgg/',
  links: '.announce_list li a[href]', article: '#zoom, .TRS_UEDITOR, #NewsArticleContent, article', focus: ['beijing', 'pilot', 'research', 'school', 'competitor'] };
const BEIJING_SCIENCE = { label: 'Beijing Municipal Science and Technology Commission',
  url: 'https://kw.beijing.gov.cn/zwgk/tzgg/', links: '.list li a[href]',
  article: '.detailed-content, .TRS_UEDITOR, article', focus: ['beijing', 'funding', 'pilot', 'research', 'policy'] };
const CODE_ORG = { label: 'CodeAI', url: 'https://code.org/en-US/about/news',
  focus: ['learning'], market: 'international', links: 'main a[href*="/news/"]',
  card: '[class*="actionBlock-module__actionBlock"]', article: 'main', articleDate: 'main p' };
const DEFAULT_SOURCES = [BEIJING_EDU, BEIJING_SCIENCE, CODE_ORG,
  ...policies.map(source => ({ ...source, market: 'china' })),
  ...schools.map(source => ({ ...source, market: 'china' }))];
const ACCEPT = 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml,text/xml';
const MAX_REQUESTS = 13; // Six official directories, an optional search, three notices with one attachment each.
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
    const cardTitle = !attachments && source.card ? context.find(source.cardTitleSelector || 'h2,h3,h4').first().text() : '';
    const title = normalize(a.attr('title') || cardTitle || a.text(), 240);
    if (!url || !title || seen.has(url) || url === base
      || /\.(?:docx?|xlsx?|zip|rar|jpe?g|png)(?:[?#]|$)/i.test(url)
      || (!attachments && /\.pdf(?:[?#]|$)/i.test(url))) return [];
    seen.add(url);
    const cardDate = source.cardDateSelector ? context.find(source.cardDateSelector).first().text()
      : source.card ? context.find('p').toArray().map(node => $(node).text().trim())
      .find(text => text.length <= 26 && dayFrom(text)) : null;
    const date = dayFrom(context.find('time').attr('datetime') || source.parseCardDate?.(cardDate || '') || cardDate || context.text())
      || dayFrom(a.attr('data-date'));
    return [{ url, title, date }];
  });
}

const FOCUS_TERMS = {
  beijing: /人工智能|科技教育|科创|青少年|中小学|北京市|beijing|AI education/i,
  funding: /资助|基金|申报|征集|揭榜|拟立项|专项|fund|grant|proposal/i,
  pilot: /试点|合作|中小学|学校|场馆|青少年|pilot|school|museum/i,
  research: /课题|实验室|科研|研究|science fair|research|lab\b/i,
  competitor: /青少年|人工智能|科创|研学|编程|课程|夏令营|冬令营|营地|教育服务|产品发布/,
  learning: /launch|product|curriculum|course|pricing|platform|pilot|classroom|learning|teacher/i,
  policy: /公司注册|注册登记|登记注册|市场主体|经营主体|开办企业|企业开办|企业登记|公司登记|设立登记|住所登记|注册资本|出资期限|营业执照|登记管理|年报|年度报告|年检|创业|初创|科技型企业|中小企业|项目落地|落地支持|场地|用房|房租|租金|租赁补贴|工位|空间支持|空间载体|孵化|入驻|众创空间|园区扶持|政策兑现|成长社区|(?:教育|人工智能|信息服务业|科创).*(?:申报|扶持|补贴)/,
  school: /校中校|校内办学|联合办学|联合学校|联合培养|协同育人|贯通培养|大中衔接|大中小学|高校.*中学|中学.*高校|共建|校企合作|合作办学|合作机构|合作伙伴|课程引进|课程服务|研学课程|科技教育|科创课程|实践基地|社会力量|项目招募|对外招募|公开招募|(?:教育|课程|研学|科创|合作|机构|青少年).*(?:比选|遴选|征集)/,
};

function opportunityFocus(focus) {
  return focus === 'policy' || focus === 'school';
}

function rank(text, topic) {
  const words = (topic.topic + ' ' + topic.scope).toLowerCase().match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu) || [];
  const lower = text.toLowerCase();
  const exact = words.filter(word => lower.includes(word)).length;
  const contextual = Object.keys(FOCUS_TERMS)
    .filter(focus => FOCUS_TERMS[focus].test(text)).length;
  if (opportunityFocus(topic.focus)) {
    if (!FOCUS_TERMS[topic.focus].test(text)) return 0;
    if (/公务员|招聘|录用|人员公示|获奖名单|采购结果|中标公告|成交公告|拟支持名单|名单进行公告/.test(text)) return 0;
    const direct = /校中校|联合办学|合作办学|联合培养|公司注册|企业登记|登记注册|注册登记|开办企业|设立登记|项目落地|场地|租金|房租|入驻|孵化|空间载体/;
    return 4 + exact + Number(direct.test(text)) * 8 + Number(/招募|征集|遴选|比选|申报|截止|延期/.test(text)) * 3;
  }
  return exact * 5 + contextual + (FOCUS_TERMS[topic.focus].test(text) ? 4 : 0);
}

async function searxCandidates(topic, sources, get, endpoint) {
  if (!endpoint) return [];
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('invalid_search_adapter');
  const query = topic.topic + ' ' + topic.scope + ' ' + {
    beijing: '北京 中小学 人工智能', funding: '资助 申报 资格 截止', pilot: '学校 场馆 合作 试点 招募',
    research: '研究 课题 科研 青少年', competitor: '国内 青少年 AI 课程 营地', learning: 'product pricing curriculum channels',
    policy: '企业登记 申报 截止 场地支持', school: '北京 中学 大学 校中校 合作 招募',
  }[topic.focus];
  url.search = new URLSearchParams({ q: query.trim(), format: 'json', time_range: 'month' }).toString();
  const response = await get(url.href, { url: endpoint, path: new URL(endpoint).pathname }, 'application/json');
  const results = JSON.parse(response.buffer.toString('utf8')).results;
  if (!Array.isArray(results)) throw new Error('invalid_search_response');
  return results.slice(0, 25).flatMap(result => {
    const source = sources.find(value => value.focus.includes(topic.focus) && urlFor(result.url, value));
    if (!source) return [];
    return [{ url: urlFor(result.url, source), title: normalize(result.title, 240), date: null, source, index: null }];
  });
}

async function findCandidates(topic, previous, env, get, currentDay, checkBefore = Infinity) {
  const sources = catalog(env);
  // Reserve two requests per candidate for the primary notice and one attachment.
  const selected = sources.filter(source => source.focus.includes(topic.focus)).slice(0, MAX_REQUESTS - 7);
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
      && (opportunityFocus(topic.focus) || (Date.parse(currentDay) - Date.parse(item.date)) <= 7 * 86_400_000));
  }).sort((a, b) => {
    const freshNotice = item => opportunityFocus(topic.focus) && item.date && Date.parse(currentDay) - Date.parse(item.date) <= 7 * 86_400_000;
    return Number(!!freshNotice(b)) - Number(!!freshNotice(a)) || rank(b.title, topic) - rank(a.title, topic)
      || String(b.date || '').localeCompare(a.date || '');
  });
  const tracked = previous.filter(item => item.checked_at <= checkBefore
    || (opportunityFocus(topic.focus) && item.state === 'unverified')).flatMap(item => {
    const discovery = JSON.parse(item.discovery);
    const source = selected.find(value => value.url === discovery.index?.url && urlFor(item.url, value))
      || selected.find(value => urlFor(item.url, value));
    if (!source) return [];
    return [{ ...discovery, url: item.url, source }];
  });
  const queued = [...fresh.slice(0, 2), ...tracked, ...fresh.slice(2)].slice(0, 3);
  return { candidates: queued, coverage };
}

function extractArticle(response, source) {
  if (!/html/i.test(response.contentType || '')) throw new Error('unreadable_article');
  const $ = cheerio.load(response.buffer.toString('utf8'));
  const meta = key => $('meta').filter((_, node) => ($(node).attr('name') || $(node).attr('property') || '').toLowerCase() === key)
    .first().attr('content');
  const title = normalize(meta('articletitle') || $(source.titleSelector || 'h1').first().text() || meta('og:title'), 240);
  const statedDate = source.articleDate
    ? $(source.articleDate).toArray().slice(0, 20).map(node => $(node).text().trim()).find(text => text.length <= 180 && dayFrom(text)) : null;
  const published = dayFrom(meta('pubdate') || meta('article:published_time') || meta('datepublished')
    || $('time[datetime]').first().attr('datetime') || statedDate);
  const updated = dayFrom(meta('article:modified_time') || meta('datemodified'));
  const article = $(source.article || 'article, main, .TRS_Editor, .TRS_UEDITOR, .article-content').first();
  const links = htmlLinks($, article.find('a[href]'), source, response.url, true);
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

module.exports = { catalog, fetchDocuments, findCandidates, extractArticle, extractPdfDetail, dayFrom, normalize, rank, opportunityFocus };
