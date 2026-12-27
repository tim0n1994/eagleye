/**
 * Eagleye — Physical AI Humanoid Connector
 *
 * Fetches news from major humanoid robotics companies via their
 * RSS feeds, news pages, and PR channels.
 *
 * Targets: Tesla Optimus, Figure AI, Boston Dynamics, Agility Robotics,
 * Apptronik, 1X Technologies, Sanctuary AI, Fourier Intelligence, Unitree, etc.
 */

const { BaseConnector, classifyFetchError } = require('./base');
const { XMLParser } = require('fast-xml-parser');
const { getDB } = require('../db/connection');
const { fetchURL, currentFetchDeadline } = require('../services/utils');
const userData = require('../db/user-data');
const { isWithinFetchWindow, fetchWindowBounds, compactDigestDate, todayDigestDate } = require('../services/date-contract');
const { load, MAX_BYTES } = require('../services/html');

// Known RSS/news sources for humanoid robotics companies
const TESLA_BLOG = 'https://www.tesla.cn/blog';
// The blog embeds only the first page of posts. Every further page is one
// request against the list-view endpoint named in that payload, so a run
// never walks more than this many pages.
const TESLA_MAX_PAGES = 3;
const HOUR_MS = 3600e3;
const ROBOT_ORIGIN = 'https://www.therobotreport.com';
const ROBOT_STREAM = 'feed/http://www.therobotreport.com/feed';
const ROBOT_NEWS = 'https://www.bing.com/news/search?q=site%3Atherobotreport.com&format=rss&sortby=Date&count=100&mkt=en-US&setlang=en-US';
const ROBOT_WINDOW_MS = 30 * 24 * HOUR_MS;
const robotXml = new XMLParser({ processEntities: true, parseTagValue: false });

function robotArticleUrl(href) {
  try {
    const url = new URL(href);
    if (url.origin !== ROBOT_ORIGIN || url.username || url.password || !/^\/[a-z0-9]+(?:-[a-z0-9]+)+\/?$/i.test(url.pathname)) return null;
    return url.origin + url.pathname.replace(/\/?$/, '/');
  } catch { return null; }
}

function latestDay(articles) {
  return articles.reduce((day, item) => {
    const value = item.published_at.slice(0, 10);
    return value > day ? value : day;
  }, '');
}
const HUMAN_NEWS_SOURCES = [
  { name: 'Tesla Optimus', url: TESLA_BLOG, type: 'scrape', gzip: true },
  { name: 'Figure AI', url: 'https://www.figure.ai/news', type: 'scrape' },
  { name: '1X Technologies', url: 'https://www.1x.tech/discover', type: 'scrape' },
  { name: 'Agility Robotics', url: 'https://www.agilityrobotics.com/press-releases', articlePath: '/content/', type: 'scrape' },
  { name: 'Sanctuary AI', url: 'https://sanctuary.ai/news/', type: 'scrape' },
  { name: 'Apptronik', url: 'https://apptronik.com/company/press-releases', articlePath: '/news-collection/', type: 'scrape' },
  { name: 'Fourier Intelligence', url: 'https://www.fftai.com/api/user/news/findPageByTypeList?typeList=1,2,3,4&pageNum=1&pageSize=20&enable=1&lang=zh_CN', type: 'json' },
  { name: 'Unitree', url: 'https://www.unitree.com/news/', type: 'scrape' },
];

// Official and industry RSS/Atom feeds.
const HUMAN_FEEDS = [
  { name: 'Boston Dynamics', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC7vVhkEfw4nOGp8TyDk7RcQ', type: 'rss' },
  { name: 'Engineered Arts', url: 'https://media.engineeredarts.com/feed/', type: 'rss' },
  { name: 'IEEE Spectrum Robotics', url: 'https://spectrum.ieee.org/feeds/topic/robotics.rss', type: 'rss' },
  { name: 'TechCrunch Robotics', url: 'https://techcrunch.com/category/robotics/feed/', type: 'rss' },
  { name: 'The Robot Report', url: ROBOT_NEWS, type: 'news-index' },
  { name: 'Humanoid History', url: 'https://humanoidhistory.substack.com/feed', type: 'rss' },
];

// Tesla puts the heading and publication day next to a generic “继续阅读”
// link. Its blog mixes English and Chinese posts, including non-robotics news.
//
// Posts are dated by calendar day only, in the publisher's zone: a Chinese
// date (2024 年 10 月 27 日) is an Asia/Shanghai day, an English one
// (October 27, 2024) a North American day. publishedAt keeps the day as
// YYYY-MM-DD (date contract), while `start`/`end` bound that local day so the
// whole day can be compared with the fetch window: a post dated "today" in
// China must not read as 15h in the future at the 01:00 Asia/Shanghai run
// (its UTC midnight is still ahead), and a late-evening US post must not read
// as a day old at the next run. The North American bounds span Eastern
// through Pacific time so DST needs no calendar.
function teslaDay(date) {
  if (typeof date !== 'string') return null;
  const cn = date.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const en = date.match(/[A-Za-z]+ \d{1,2}, \d{4}/);
  const midnight = cn ? Date.UTC(+cn[1], +cn[2] - 1, +cn[3]) : en ? Date.parse(en[0] + ' UTC') : NaN;
  if (!Number.isFinite(midnight)) return null;
  return {
    publishedAt: new Date(midnight).toISOString().slice(0, 10),
    start: midnight + (cn ? -8 : 4) * HOUR_MS,
    end: midnight + (cn ? 16 : 32) * HOUR_MS,
  };
}

function teslaDayInWindow(day) {
  const { start, end } = fetchWindowBounds();
  return day.end >= start && day.start <= end;
}

// Reads the teaser cards plus the embedded `blog_posts` payload (engine,
// items, items_per_page, page, total_items, endpoint, tags). `moreItems`
// holds the items of pages fetched by _teslaOlderPages.
function teslaListing(html, moreItems = []) {
  const $ = load(html);
  const posts = new Map();
  const listing = { posts, items: [], itemsPerPage: 0, totalItems: 0, page: 0, endpoint: null, tags: 'none' };
  function add(href, title, summary, date) {
    if (typeof href !== 'string' || !href || !title) return;
    let url;
    try { url = new URL(href, TESLA_BLOG); } catch { return; }
    if (url.origin !== new URL(TESLA_BLOG).origin || !url.pathname.startsWith('/blog/')) return;
    const key = url.origin + url.pathname.replace(/\/$/, '');
    const day = teslaDay(date);
    // An undated copy of a post must not replace its dated entry.
    if (!day && posts.get(key)?.day) return;
    posts.set(key, {
      title,
      summary,
      day,
    });
  }
  $('.tcl-article-teaser').each((_, el) => {
    const card = $(el);
    add(card.find('a[href*="/blog/"]').first().attr('href'),
      card.find('.tcl-article-teaser__heading').text().trim(),
      card.find('.tcl-article-teaser__article-summary p').text().trim(),
      card.find('.tcl-article-teaser__published-date').text());
  });
  $('script[type="application/json"][data-info^="react-data-list_view_"]').each((_, el) => {
    let payload;
    try { payload = JSON.parse($(el).html()); } catch { return; }
    const data = payload?.data;
    if (data?.engine !== 'blog_posts' || !Array.isArray(data.items)) return;
    Object.assign(listing, {
      items: data.items,
      itemsPerPage: Number(data.items_per_page) || 0,
      totalItems: Number(data.total_items) || 0,
      page: Number(data.page) || 0,
      endpoint: typeof data.endpoint === 'string' ? data.endpoint : null,
      tags: data.tags || 'none',
    });
  });
  for (const post of [...listing.items, ...moreItems]) {
    if (typeof post?.heading !== 'string' || typeof post.published_date !== 'string') continue;
    const summary = typeof post.summary === 'string' ? load(post.summary).text().trim() : '';
    add(post.url, post.heading.trim(), summary, post.published_date);
  }
  return listing;
}

// URL of the next listing page, or null when the payload says there is no
// next page, the endpoint is not same-origin, or the current page already
// reaches back past the window (nothing older can be in window).
function teslaNextPage(listing) {
  const { items, itemsPerPage, totalItems, page, endpoint, tags } = listing;
  if (typeof endpoint !== 'string' || !(itemsPerPage > 0) || (page + 1) * itemsPerPage >= totalItems) return null;
  const dated = items.map(post => teslaDay(post.published_date)).filter(Boolean);
  if (!dated.length || dated.some(day => day.end < fetchWindowBounds().start)) return null;
  const path = endpoint.split('{items_per_page}').join(itemsPerPage)
    .split('{page}').join(page + 1).split('{tags}').join(encodeURIComponent(tags || 'none'));
  try {
    const url = new URL(path, TESLA_BLOG);
    return url.origin === new URL(TESLA_BLOG).origin ? url.href : null;
  } catch { return null; }
}

const TESLA_SUBJECT = /\b(?:optimus|tesla[ -]?bot|humanoids?)\b|人[形型]机器人|擎天柱|特斯拉机器人/i;

class HumanoidConnector extends BaseConnector {
  constructor() {
    super('physical-ai-humanoid');
  }

  async fetch(date, { stats = {}, signal } = {}) {
    const items = [];
    let succeeded = 0;
    const endpointState = userData.getValue('humanoid_endpoint_state') || {};
    const defer = (source, state) => {
      stats.failed = (stats.failed || 0) + 1;
      const retryAt = state.next_retry_at;
      if (!stats.next_retry_at || retryAt < stats.next_retry_at) stats.next_retry_at = retryAt;
      (stats.partialErrors ||= []).push({ source: source.name, error: state.error, next_retry_at: retryAt });
    };
    const coolingDown = source => {
      const state = endpointState[source.url];
      if (!state || Date.parse(state.next_retry_at) <= Date.now()) return null;
      stats.deferred = (stats.deferred || 0) + 1;
      return state;
    };
    const failed = (source, err) => {
      signal?.throwIfAborted();
      const failures = (endpointState[source.url]?.failures || 0) + 1;
      const blocked = [401, 403, 429].includes(Number(err.upstreamStatus));
      const maxHours = blocked ? 24 : 6;
      const hours = Math.min(maxHours, (blocked ? 6 : 0.5) * 2 ** Math.min(failures - 1, 5));
      const state = { failures, error: err.message.slice(0, 240), error_class: classifyFetchError(err), http_status: err.upstreamStatus,
        next_retry_at: new Date(Date.now() + hours * 3600000).toISOString() };
      endpointState[source.url] = state;
      userData.setValue('humanoid_endpoint_state', endpointState);
      console.error(`[${this.slug}] ${source.type} failed (${source.name} ${source.url}):`, err.message);
      return state;
    };
    const recovered = source => {
      if (endpointState[source.url]) {
        delete endpointState[source.url];
        userData.setValue('humanoid_endpoint_state', endpointState);
      }
    };
    // D2: digest date basis is the requested local digest date (fallback:
    // local today), never the item's own UTC day.
    const dateStr = date || compactDigestDate(todayDigestDate());

    // Fetch from RSS feeds
    for (const source of HUMAN_FEEDS) {
      signal?.throwIfAborted();
      if (source.url === ROBOT_NEWS) {
        const result = await this._robotReport(dateStr, source, stats, signal, { coolingDown, failed, recovered, defer });
        items.push(...result.articles);
        if (result.available) succeeded++;
        continue;
      }
      let failure = coolingDown(source);
      if (!failure) {
        stats.requested = (stats.requested || 0) + 1;
        try {
          const xml = await fetchURL(source.url, { signal });
          items.push(...this._parseRSS(xml, dateStr, source.name));
          succeeded++;
          recovered(source);
          continue;
        } catch (err) {
          failure = failed(source, err);
        }
      }
      defer(source, failure);
    }

    // Scrape company news pages
    for (const source of HUMAN_NEWS_SOURCES) {
      signal?.throwIfAborted();
      const cooldown = coolingDown(source);
      if (cooldown) {
        defer(source, cooldown);
        continue;
      }
      stats.requested = (stats.requested || 0) + 1;
      try {
        const body = await fetchURL(source.url, { signal, gzip: source.gzip, maxBytes: MAX_BYTES });
        const moreItems = source.url === TESLA_BLOG ? await this._teslaOlderPages(body, { signal, dateStr }) : [];
        const parsed = source.type === 'json'
          ? this._parseFourier(body, dateStr)
          : this._scrapePage(body, dateStr, source.name, source.url, source.articlePath, moreItems);
        items.push(...parsed);
        succeeded++;
        recovered(source);
      } catch (err) {
        defer(source, failed(source, err));
      }
    }

    if (!succeeded) throw new Error('All humanoid news endpoints failed');
    return items;
  }

  // Tesla blog pages beyond the embedded first one (see TESLA_MAX_PAGES). The
  // page is only requested while every dated post so far is inside the fetch
  // window, so a missing or failing endpoint leaves a complete in-window
  // listing in place and is logged instead of failing the source.
  async _teslaOlderPages(html, { signal, dateStr } = {}) {
    const pages = [];
    // _scrapePage only collects for the current local day (see its gate).
    if (dateStr !== compactDigestDate(todayDigestDate())) return pages;
    let listing = teslaListing(html);
    for (let page = 1; page < TESLA_MAX_PAGES; page++) {
      const url = teslaNextPage(listing);
      if (!url) break;
      let payload;
      try {
        payload = JSON.parse(await fetchURL(url, { signal, gzip: true, maxBytes: MAX_BYTES, headers: { Accept: 'application/json' } }));
      } catch (err) {
        signal?.throwIfAborted();
        console.warn(`[${this.slug}] Tesla blog page ${page} unavailable (${url}): ${err.message.replace(/\s+/g, ' ').slice(0, 160)}`);
        break;
      }
      if (!Array.isArray(payload?.items) || !payload.items.length) break;
      pages.push(...payload.items);
      listing = { ...listing, items: payload.items, page };
    }
    return pages;
  }

  async _robotReport(dateStr, source, stats, signal, retry) {
    const since = Date.now() - ROBOT_WINDOW_MS;
    const read = url => {
      stats.requested = (stats.requested || 0) + 1;
      return fetchURL(url, { signal, timeoutMs: 12000, gzip: true, maxBytes: MAX_BYTES,
        deadline: Math.min(currentFetchDeadline() ?? Infinity, Date.now() + 12000) });
    };
    const failures = {};
    const attempt = async (via, fetchArticles) => {
      try { return await fetchArticles(); }
      catch (err) { signal?.throwIfAborted(); failures[via] = err; return []; }
    };
    let failure = retry.coolingDown(source);
    const primary = failure ? [] : await attempt('bing-news',
      async () => this._parseRobotNews(await read(source.url), dateStr, since));
    // The index covers the publisher's current reporting. Its ranked result set
    // can omit articles, so replay the entire recent RSS archive independently.
    const archive = await attempt('feedly', () => this._robotArchive(read, dateStr, since));
    const latest = latestDay(primary);
    const archiveDay = latestDay(archive);
    const stored = getDB()?.prepare(`SELECT max(substr(published_at,1,10)) AS day FROM information_items
      WHERE source_id=? AND canonical_url GLOB 'https://www.therobotreport.com/*' AND published_at<=?`)
      .get(this.getSourceId(), new Date().toISOString())?.day || '';
    const freshDay = new Date(Date.now() - 7 * 24 * HOUR_MS).toISOString().slice(0, 10);
    const minimum = stored > freshDay ? stored : freshDay;
    if (!failure && (failures['bing-news'] || latest < minimum || latest < archiveDay)) {
      const stale = Object.assign(new Error('News index is behind the publisher archive or the freshness window'), { name: 'StaleFeed' });
      failure = retry.failed(source, failures['bing-news'] || stale);
    }
    const articles = new Map(primary.map(item => [item.canonical_url, item]));
    // Prefer the original RSS timestamp for overlaps. Bing's localized clock
    // can differ from the publisher by hours, so the index supplies days only.
    for (const item of archive) articles.set(item.canonical_url, item);
    if (!failure) {
      retry.recovered(source);
      (stats.primaries ||= []).push({ source: source.name, via: 'bing-news', items: primary.length,
        latest_published_at: latest, archive_items: archive.length, archive_latest: archiveDay || null });
      if (failures.feedly) {
        stats.failed = (stats.failed || 0) + 1;
        (stats.partialErrors ||= []).push({ source: source.name, error: 'Feedly archive: ' + failures.feedly.message.slice(0, 160) });
      }
    } else if (archiveDay >= minimum) {
      (stats.fallbacks ||= []).push({ source: source.name, via: 'feedly', items: archive.length,
        latest_published_at: archiveDay, primary_status: failure.http_status, primary_error: failure.error_class,
        next_retry_at: failure.next_retry_at });
    } else {
      retry.defer(source, { ...failure, error: `${failure.error}. Feedly archive: ${failures.feedly?.message.slice(0, 160) || 'stale (' + archiveDay + ')'}` });
    }
    console.log(`[${this.slug}] The Robot Report: Bing News ${primary.length} (latest ${latest || 'none'}), Feedly ${archive.length} (latest ${archiveDay || 'none'})`);
    return { articles: [...articles.values()], available: !failure || archiveDay >= minimum };
  }

  _parseRobotNews(body, dateStr, since) {
    if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('Invalid news index XML');
    const channel = robotXml.parse(body)?.rss?.channel;
    if (channel?.title !== 'site:therobotreport.com - BingNews') throw new Error('Unexpected publisher news index');
    const items = [];
    for (const row of [channel.item || []].flat()) {
      if (row?.['News:Source'] !== 'The Robot Report' || typeof row.title !== 'string' || !row.title.trim()) continue;
      let tracker;
      try { tracker = new URL(row.link); } catch { continue; }
      if (!['http:', 'https:'].includes(tracker.protocol) || tracker.host !== 'www.bing.com'
        || tracker.pathname !== '/news/apiclick.aspx' || tracker.username || tracker.password) continue;
      const url = robotArticleUrl(tracker.searchParams.get('url'));
      const date = Date.parse(row.pubDate);
      if (!url || !Number.isFinite(date) || date < since || date > Date.now()) continue;
      items.push({ ...this.normalize({ title: row.title.trim(), url,
        publishedAt: new Date(date).toISOString().slice(0, 10),
        description: typeof row.description === 'string' ? row.description.slice(0, 2000) : '',
        sourcePayload: { company: 'The Robot Report', feed_type: 'publisher-news-index', via: 'bing-news',
          category: 'humanoid-robotics', index_pub_date: row.pubDate },
      }), digest_date: dateStr });
    }
    if (!items.length) throw Object.assign(new Error('No recent articles attributed to The Robot Report'), { code: 'EMPTY_FEED' });
    return items;
  }

  async _robotArchive(read, dateStr, since) {
    const endpoint = new URL('https://cloud.feedly.com/v3/streams/contents');
    endpoint.searchParams.set('streamId', ROBOT_STREAM);
    endpoint.searchParams.set('newerThan', String(since));
    endpoint.searchParams.set('count', '100');
    const items = [];
    const cursors = new Set();
    for (let page = 0; page < 4; page++) {
      const feed = JSON.parse(await read(endpoint.href));
      if (feed.id !== ROBOT_STREAM || !Array.isArray(feed.items)) throw new Error('Invalid Robot Report archive');
      for (const article of feed.items) {
        const url = robotArticleUrl(article.alternate?.[0]?.href);
        if (article.origin?.streamId !== ROBOT_STREAM || !article.title?.trim() || !url
          || !Number.isFinite(article.published) || article.published < since || article.published > Date.now()) continue;
        const summary = load(article.summary?.content || '');
        items.push({ ...this.normalize({ title: article.title.trim(), url,
          description: summary('p').first().text().trim().slice(0, 2000),
          publishedAt: new Date(article.published).toISOString(),
          sourcePayload: { company: 'The Robot Report', feed_type: 'rss', via: 'feedly', category: 'humanoid-robotics' },
        }), digest_date: dateStr });
      }
      if (!feed.continuation) {
        // Some public stream responses omit their cursor at the page limit.
        // A full last page cannot prove coverage back to our requested date.
        if (feed.items.length >= 100 && feed.items.every(article => article.published > since)) break;
        if (feed.items.length && !items.length) throw new Error('No usable publisher records in Robot Report archive');
        return items;
      }
      if (typeof feed.continuation !== 'string' || cursors.has(feed.continuation)) break;
      cursors.add(feed.continuation);
      endpoint.searchParams.set('continuation', feed.continuation);
    }
    throw new Error('Incomplete Robot Report archive pagination');
  }

  _parseFourier(body, dateStr) {
    const response = JSON.parse(body);
    if (response.success !== true || !Array.isArray(response.data?.content)) {
      throw new Error('Invalid Fourier newsroom response');
    }
    return response.data.content.filter(row => row.id && row.title).map(row => ({
      ...this.normalize({
        title: row.title,
        url: row.contentType === 2 && /^https?:\/\//.test(row.profile || '')
          ? row.profile : `https://www.fftai.com/fourier/article/${encodeURIComponent(row.id)}`,
        publishedAt: row.publishDate || row.createTime || null,
        language: 'zh',
        sourcePayload: { company: 'Fourier Intelligence', feed_type: 'official-api', category: 'humanoid-robotics' },
      }),
      digest_date: dateStr,
    }));
  }

  _parseRSS(xml, dateStr, sourceName) {
    const items = [];
    const itemRegex = /<(item|entry)>([\s\S]*?)<\/\1>/gi;
    let match;

    while ((match = itemRegex.exec(xml)) !== null) {
      const block = match[2];

      const getField = (tag) => {
        const cdataMatch = block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${tag}>`, 'i'));
        if (cdataMatch) return cdataMatch[1];
        const m2 = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
        return m2 ? m2[1].trim() : '';
      };

      let link = getField('link');
      if (!link) {
        const linkHref = block.match(/<link\s+[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
        link = linkHref ? linkHref[1] : '';
      }

      const pubDate = getField('pubDate') || getField('published') || getField('updated');
      const description = getField('description') || getField('summary') || '';
      const title = getField('title') || '[No Title]';

      // D2 time-window freshness replaces the digest-day == item-UTC-day
      // equality filter; items without a parseable pubDate keep the legacy
      // keep-behavior (judged against fetch time).
      const pubTs = Date.parse(pubDate);
      const effectiveTs = Number.isFinite(pubTs) ? pubTs : Date.now();
      if (dateStr && !isWithinFetchWindow(effectiveTs)) continue;

      items.push({
        ...this.normalize({
          title,
          url: link,
          description: description.replace(/<[^>]*>/g, '').slice(0, 2000),
          publishedAt: pubDate || new Date().toISOString(),
          sourcePayload: {
            company: sourceName,
            feed_type: 'rss',
            category: 'humanoid-robotics',
          },
        }),
        digest_date: dateStr,
      });
    }

    return items;
  }

  _scrapePage(html, dateStr, companyName, pageUrl, articlePath, moreItems = []) {
    const items = [];
    const now = new Date();
    // D2: the company-page add-on gate compares against the LOCAL calendar
    // today (the digest date basis). The old UTC-today comparison kept the
    // gate permanently closed during the 01:00 Asia/Shanghai run, when UTC is
    // still on the previous day.
    const todayStr = compactDigestDate(todayDigestDate(now));

    if (dateStr !== todayStr) return items; // Only scrape for the current local day

    // Try to extract article links and titles
    const tesla = pageUrl === TESLA_BLOG;
    const teasers = tesla && /tcl-article-teaser|react-data-list_view_/.test(html) ? teslaListing(html, moreItems).posts : null;
    const articleRegex = /<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    function* links() {
      // Structured listings carry dates. A second, undated anchor for the
      // same article must not put an expired post back into the feed.
      if (teasers) {
        for (const href of teasers.keys()) yield [href];
        return;
      }
      for (const [, href, label] of html.matchAll(articleRegex)) yield [href, label];
    }
    const seen = new Set();
    let listed = 0;
    let newest = null;

    for (const [link, label] of links()) {
      let href = link;
      const teaser = teasers?.get(href);
      const text = teaser?.title || label.replace(/<[^>]*>/g, '').trim();

      // Filter for meaningful article links
      if (!text || (!teaser && text.length < 15)) continue;
      if (href.startsWith('#') || href.startsWith('javascript:')) continue;

      // Resolve relative URLs
      if (href.startsWith('/')) {
        try {
          const base = new URL(pageUrl);
          href = `${base.protocol}//${base.host}${href}`;
        } catch { continue; }
      } else if (!href.startsWith('http')) {
        continue;
      }
      // Reject navigation links when migrating company listing URLs.
      let articleUrl;
      try { articleUrl = new URL(href); } catch { continue; }
      const listingUrl = new URL(pageUrl);
      const listingPath = listingUrl.pathname.replace(/\/$/, '');
      if (articleUrl.origin !== listingUrl.origin ||
          !articleUrl.pathname.startsWith(articlePath || listingPath + '/') ||
          articleUrl.pathname.replace(/\/$/, '') === listingPath ||
          /\/category\//.test(articleUrl.pathname)) continue;

      if (tesla) {
        listed++;
        if (teaser?.day && (!newest || teaser.day.start > newest.day.start)) newest = { day: teaser.day, url: href };
        const subject = [text, teaser?.summary, articleUrl.pathname].join(' ');
        if (!TESLA_SUBJECT.test(subject)) continue;
        if (teaser?.day && !teslaDayInWindow(teaser.day)) continue;
      }

      const key = text.slice(0, 50);
      if (seen.has(key)) continue;
      seen.add(key);

      items.push({
        ...this.normalize({
          title: text,
          url: href,
          description: teaser?.summary || `${companyName} news: ${text}`,
          // A listing without an article date does not establish publication time.
          publishedAt: teaser?.day?.publishedAt || null,
          sourcePayload: {
            company: companyName,
            scraped_from: pageUrl,
            feed_type: 'scrape',
            category: 'humanoid-robotics',
          },
          popularity: {},
          score: 0,
        }),
        digest_date: dateStr,
      });

      // Limit to 5 items per source
      if (items.length >= 5) break;
    }

    if (tesla && !listed) throw new Error('No recognizable articles on Tesla blog');
    // A recognizable listing with nothing to collect is either a dormant blog
    // or an active one without Optimus news; say which, so an empty round is
    // distinguishable in the journal from a broken source.
    if (tesla && listed && !items.length) {
      const where = newest ? `newest post ${newest.day.publishedAt} ${newest.url}` : 'no dated post';
      const dormant = newest && !teslaDayInWindow(newest.day);
      const line = `[${this.slug}] Tesla blog ${dormant ? 'dormant, newest post outside the fetch window' : 'has no in-window Optimus post'} (${listed} listed, ${where})`;
      if (dormant) console.warn(line); else console.log(line);
    }
    return items;
  }
}

module.exports = { HumanoidConnector };
