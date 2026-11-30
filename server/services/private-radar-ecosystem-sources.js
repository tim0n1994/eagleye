const cheerio = require('cheerio');
const { XMLParser } = require('fast-xml-parser');
const { fetchPublic } = require('./publishing-media');
const { dayFrom, normalize } = require('./private-radar-research-sources');

const XML = new XMLParser({ processEntities:false, parseTagValue:false, ignoreAttributes:false });
const DISCOVERY = 'https://news.google.com/rss/search';

function cleanUrl(raw, base) {
  if (typeof raw !== 'string' || !raw || raw.length > 1600) return null;
  try {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.pathname.length > 900) return null;
    if (/\.(?:pdf|docx?|zip|xml|png|jpe?g|mp4|pptx?)(?:$|\/)/i.test(url.pathname)) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^utm_|^(gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    return url;
  } catch {
    return null;
  }
}

function firstParty(url, site) {
  return url && url.hostname === new URL(site.url).hostname && url.pathname.startsWith(site.path)
    && !/\/(?:login|search|sitemap|feed|contact|privacy|terms)(?:\/|$)/i.test(url.pathname);
}

function discoverSource(url, lane, profile) {
  const known = profile.sources.find(site => firstParty(url, site));
  if (known || !lane || !url || !profile.allowInstitutionalDiscovery) return known;
  if (!/\.(?:gov\.cn|gov|edu\.cn|edu|ac\.uk)$/i.test(url.hostname)) return null;
  const site = { url:url.origin, path:'/', label:url.hostname, lane, region:profile.localHosts.has(url.hostname) ? 'local' : 'other', content:'main, article, .TRS_UEDITOR, .TRS_Editor, #zoom' };
  return firstParty(url, site) ? site : null;
}

async function search(query) {
  const url = new URL(DISCOVERY);
  const chinese = /\p{Script=Han}/u.test(query);
  url.search = new URLSearchParams({ q:query, hl:chinese?'zh-CN':'en-US', gl:chinese?'CN':'US',
    ceid:chinese?'CN:zh-Hans':'US:en' });
  const result = await fetchPublic(url, { maxBytes:200_000, timeoutMs:8000, accept:'application/rss+xml',
    allowUrl:value => value.origin === url.origin && value.pathname === url.pathname });
  const body = result.buffer.toString('utf8');
  if (!/^\s*(?:<\?xml[^>]*>\s*)?<rss\b/i.test(body) || /<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('invalid_discovery_feed');
  const channel = XML.parse(body).rss?.channel;
  if (!channel) throw new Error('invalid_discovery_feed');
  const items = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];
  return items.slice(0, 8).flatMap(item => {
    const url = cleanUrl(item.link);
    const title = normalize(item.title, 180);
    const publisher = cleanUrl(item.source?.['@_url']);
    const label = normalize(item.source?.['#text'] || item.source, 90);
    return url && title ? [{ url:url.href, title, publisher:publisher?.hostname || '', label }] : [];
  });
}

function blockText($, root, selector) {
  return root.find(selector).toArray().map(node => $(node).text().trim()).filter(Boolean).join('\n');
}

async function readPrimary(url, site, profile) {
  if (!firstParty(cleanUrl(url), site)) throw new Error('unknown_primary');
  const page = await fetchPublic(url, { maxBytes:1_500_000, timeoutMs:8000, accept:'text/html',
    allowUrl:next => firstParty(next, site) });
  if (!/html/i.test(page.contentType || '')) throw new Error('unreadable_primary');
  const $ = cheerio.load(page.buffer.toString('utf8'));
  const headline = normalize($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text(), 180);
  const meta = pattern => $('meta').filter((_, node) =>
    pattern.test($(node).attr('name') || $(node).attr('property') || '')).first().attr('content');
  const rawDate = meta(/^(?:PubDate|article:published_time|datePublished)$/i)
    || $('time[datetime]').first().attr('datetime');
  const attribution = meta(/^(?:ContentSource|source)$/i) || '';
  if (!site.id && /转载|媒体|repost|syndicated/i.test(attribution)) {
    throw new Error('reposted_evidence');
  }
  const base = cleanUrl(page.url);
  $('script,style,nav,footer,header,form,iframe,svg,noscript').remove();
  const root = $(site.content).first();
  const area = root.length ? root : $('body');
  const raw = blockText($, area, 'h2,h3,p,li,tr') || area.text();
  const body = normalize(raw.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email omitted]')
    .replace(/\b0\d{2,3}-\d{7,8}\b/g, '[phone omitted]'), 5400);
  if (body.length < 220 || !headline || /access denied|forbidden|not found|just a moment/i.test(headline)) {
    throw new Error('empty_primary');
  }
  const links = area.find('a[href]').toArray().slice(0, 110).flatMap(node => {
    const link = cleanUrl($(node).attr('href'), page.url);
    const source = discoverSource(link, site.lane, profile);
    const title = normalize($(node).text(), 130);
    return link && source && title.length > 8 && link.href !== base?.href ? [{ url:link.href, title, site:source }] : [];
  });
  return { url:page.url, headline, published:dayFrom(rawDate), label:site.label, lane:site.lane, region:site.region, body, links };
}

function discoveryScore(result, query) {
  const lower = result.title.toLowerCase();
  const terms = query.toLowerCase().match(/[a-z]{4,}|[\p{Script=Han}]{2,4}/gu) || [];
  return terms.filter(word => lower.includes(word)).length
    + Number(/教育|人工智能|青少年|研究|科创|learn|student|research|curriculum|school|funding|education/i.test(result.title));
}

async function directoryLinks(directory, reported, plan, profile) {
  const base = cleanUrl(directory.url);
  const page = await fetchPublic(base, { maxBytes:1_200_000, timeoutMs:8000, accept:'text/html,application/rss+xml,application/xml',
    allowUrl:next => next.hostname===base.hostname });
  const body = page.buffer.toString('utf8');
  let records;
  if (/<rss\b/i.test(body.slice(0, 180)) && !/<!DOCTYPE|<!ENTITY/i.test(body)) {
    const item = XML.parse(body).rss?.channel?.item;
    records = Array.isArray(item) ? item : item ? [item] : [];
    records = records.slice(0, 80).map(row => ({ link:row.link, title:row.title }));
  } else {
    const $ = cheerio.load(body);
    records = $('main a[href], li a[href], .list a[href]').toArray().slice(0, 200)
      .map(node => ({link:$(node).attr('href'),title:$(node).attr('title') || $(node).text()}));
  }
  const candidates = records.flatMap(row => {
    const url = cleanUrl(row.link, page.url);
    const title = normalize(row.title,180);
    const site = discoverSource(url, directory.lane, profile);
    if (!site || title.length<15 || url.href===base.href) return [];
    const normalized = title.toLowerCase();
    const matched = reported.some(hit => hit.publisher===url.hostname && hit.title.toLowerCase().includes(normalized));
    const score = matched ? 12 : Math.max(0,...plan.map(item => discoveryScore({title},item.query)));
    return score>=3 ? [{url:url.href,site,score}] : [];
  });
  return candidates.sort((a,b)=>b.score-a.score).slice(0,2);
}

async function collect(plan, profile) {
  const searches = await Promise.allSettled(plan.map(task => search(task.query)));
  const indexed = searches.flatMap((item, index) => item.status === 'fulfilled'
    ? item.value.filter(result => discoveryScore(result, plan[index].query) >= 2)
      .map(result => ({...result,lane:plan[index].lane})) : []);
  const all = [...new Map(indexed.map(item => [item.url, item])).values()];
  const priorities = new Map(plan.map((task, index) => [task.lane, index]));
  const known = all.flatMap(hit => {
    const site = discoverSource(cleanUrl(hit.url), hit.lane, profile);
    return site ? [{ url:hit.url, site }] : [];
  });
  const opening = [...profile.sources].sort((a,b) => (priorities.get(a.lane) ?? 9) - (priorities.get(b.lane) ?? 9))
    .map(site => ({url:site.url,site}));
  const checkedDirectories = Promise.allSettled(profile.directories.map(dir => directoryLinks(dir, all, plan, profile)));
  const pending = new Map();
  async function read({url,site}) {
    if (!pending.has(url)) pending.set(url, readPrimary(url,site,profile).catch(() => null));
    return pending.get(url);
  }
  const core = (await Promise.all(opening.map(read))).filter(Boolean);
  const references = core.flatMap(doc => doc.links).filter(link =>
    /price|free|pilot|faq|apply|eligib|grant|curricul|partner|research|学校|准入|申报|基金|课题|合作/i.test(link.title));
  const directories = await checkedDirectories;
  const discovered = directories.flatMap(row => row.status==='fulfilled' ? row.value : []).sort((a,b) => b.score-a.score);
  const next = [...known, ...discovered.slice(0,3), ...references].filter(item => !pending.has(item.url));
  const detailed = (await Promise.all([...new Map(next.map(item => [item.url,item])).values()].slice(0, 5).map(read))).filter(Boolean);
  const documents = [...new Map([...core, ...detailed].map(doc => [doc.url, doc])).values()]
    .map(({ links: _links, ...doc }) => doc);
  return {
    documents,
    coverage: { queries:plan.length, searches:searches.filter(row => row.status==='fulfilled').length,
      directories:directories.filter(row => row.status==='fulfilled').length,
      candidate_hits:all.length, source_reads:pending.size, readable:documents.length,
      directory_reads:detailed.filter(doc => discovered.some(link => link.url===doc.url)).length,
      sources:[...new Set(documents.map(doc => doc.label))],
    unavailable:opening.filter(item => !core.some(doc => doc.url===item.url))
        .map(item => item.site.label).concat(directories.flatMap((row,i) =>
          row.status==='rejected' ? [new URL(profile.directories[i].url).hostname] : [])) },
    leads:plan.flatMap(task => all.filter(hit => hit.lane===task.lane).slice(0,1)),
  };
}

module.exports = { collect };
