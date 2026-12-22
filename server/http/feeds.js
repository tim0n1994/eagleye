'use strict';

const { getDB } = require('../db/connection');
const { escapeXML, fetchURL } = require('../services/utils');
const { todayDigestDate, compactDigestDate } = require('../services/date-contract');
const { sendJSON, sendError } = require('../routes/_shared');

async function proxyRSS(rssUrl) {
  const xml = await fetchURL(rssUrl);

  const items = [];
  const titleMatch = xml.match(/<title>([^<]*)<\/title>/);
  const feedTitle = titleMatch ? titleMatch[1] : '';

  const itemRegex = /<(item|entry)>([\s\S]*?)<\/\1>/gi;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(xml)) !== null) {
    const block = itemMatch[2];

    const getField = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${tag}>`, 'i'));
      if (m) return m[1];
      const m2 = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m2 ? m2[1].trim() : '';
    };

    let link = getField('link');
    if (!link) {
      const linkHrefMatch = block.match(/<link\s+[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
      link = linkHrefMatch ? linkHrefMatch[1] : '';
    }

    const guidRaw = getField('guid') || getField('id');
    const pubDate = getField('pubDate') || getField('published') || getField('updated');
    const description = getField('description') || getField('content') || getField('summary') || '';

    const extractImg = (html) => {
      if (!html) return '';
      const m = html.match(/<img[^>]+src=["']([^"']+)["'][^>]*>/i);
      return m ? m[1] : '';
    };

    items.push({
      title: getField('title') || '[No Title]',
      link: link || guidRaw || '',
      pubDate: pubDate || '',
      description: description,
      image: extractImg(description),
    });
  }

  return {
    status: 'ok',
    feed: { title: feedTitle, url: rssUrl },
    items: items.slice(0, 35),
  };
}

// Materialize the page first. One indexed lookup per item selects a single
// summary even when older versions are still present in the archive.
function latestFeedItems(db) {
  return db.prepare(`
    WITH latest AS MATERIALIZED (
      SELECT i.id, i.rowid AS sequence, i.canonical_url, i.title, i.published_at, i.created_at,
             s.label AS source_label, s.slug AS source_slug
      FROM information_items i JOIN sources s ON i.source_id = s.id
      ORDER BY i.published_at DESC, i.rowid DESC
      LIMIT 50
    )
    SELECT i.*, a.one_liner, a.short_summary
    FROM latest i LEFT JOIN ai_summaries a ON a.rowid = (
      SELECT rowid FROM ai_summaries WHERE item_id = i.id
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    )
    ORDER BY i.published_at DESC, i.sequence DESC
  `).all();
}

function generateFeedXML() {
  const db = getDB();
  if (!db) return '<feed xmlns="http://www.w3.org/2005/Atom"><title>Eagleye</title></feed>';

  const items = latestFeedItems(db);

  const entries = items.map(item => {
    const updated = item.published_at || item.created_at;
    return `
  <entry>
    <id>${escapeXML(item.canonical_url || item.id)}</id>
    <title>${escapeXML(item.title)}</title>
    <link href="${escapeXML(item.canonical_url || '')}"/>
    <published>${escapeXML(updated)}</published>
    <updated>${escapeXML(updated)}</updated>
    <author><name>${escapeXML(item.source_label || 'Eagleye')}</name></author>
    <summary type="html">${escapeXML(item.short_summary || item.one_liner || '')}</summary>
    <category term="${escapeXML(item.source_slug || '')}"/>
  </entry>`;
  }).join('');

  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Eagleye — Technology Intelligence</title>
  <link href="/"/>
  <link rel="self" href="/feed.xml"/>
  <updated>${escapeXML(new Date().toISOString())}</updated>
  <author><name>Eagleye</name></author>
  <id>urn:eagleye:feed</id>
  <subtitle>AI-driven technology intelligence radar</subtitle>${entries}
</feed>`;
}

function generateFeedJSON() {
  const db = getDB();
  if (!db) return { version: 'https://jsonfeed.org/version/1', title: 'Eagleye' };

  const items = latestFeedItems(db);

  return {
    version: 'https://jsonfeed.org/version/1',
    title: 'Eagleye — Technology Intelligence',
    home_page_url: '/',
    feed_url: '/feed.json',
    description: 'AI-driven technology intelligence radar',
    items: items.map(item => {
      return {
        id: item.canonical_url || item.id,
        url: item.canonical_url || '',
        title: item.title,
        content_text: item.short_summary || '',
        summary: item.one_liner || '',
        date_published: item.published_at || item.created_at,
        authors: [{ name: item.source_label || 'Eagleye' }],
        tags: [item.source_label || ''].filter(Boolean),
      };
    }),
  };
}

function mainFeed(req, res, { pathname }) {
  try {
    if (pathname === '/feed.json') return sendJSON(res, 200, generateFeedJSON());
    const feed = generateFeedXML();
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(feed);
  } catch (err) {
    sendError(res, 500, `Feed error: ${err.message}`);
  }
}

async function rssProxy(req, res, parsed) {
  const rssUrl = parsed.query.url;
  if (!rssUrl || typeof rssUrl !== 'string') return sendError(res, 400, 'URL required');

  // Only proxy a URL already registered by the operator.
  const known = getDB()?.prepare('SELECT 1 FROM sources WHERE feed_url = ?').get(rssUrl);
  if (!known) return sendError(res, 403, 'Feed not registered');

  try {
    const result = await proxyRSS(rssUrl);
    sendJSON(res, 200, result);
  } catch (err) {
    sendError(res, 502, `RSS proxy error: ${err.message}`);
  }
}

function opml(req, res, parsed, port) {
  try {
    const db = getDB();
    const sources = db.prepare('SELECT label, slug, feed_url FROM sources WHERE is_active = 1 AND feed_url IS NOT NULL').all();
    let opml = '<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n<head><title>Eagleye Sources</title></head>\n<body>\n';
    for (const s of sources) {
      opml += `  <outline text="${escapeXML(s.label)}" title="${escapeXML(s.label)}" type="rss" xmlUrl="${escapeXML(s.feed_url)}" htmlUrl="/sources/${escapeXML(s.slug)}"/>\n`;
    }
    // Add watchlist + topic feeds
    opml += `  <outline text="Eagleye Watchlist" type="rss" xmlUrl="http://localhost:${port}/watchlist/feed.xml" htmlUrl="/watchlist"/>\n`;
    opml += `  <outline text="Eagleye Main Feed" type="rss" xmlUrl="http://localhost:${port}/feed.xml" htmlUrl="/"/>\n`;
    opml += '</body>\n</opml>';
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(opml);
  } catch (err) {
    sendError(res, 500, `OPML error: ${err.message}`);
  }
}

function weeklyEmail(req, res, parsed, port) {
  try {
    const db = getDB();
    const start = new Date();
    const endDate = todayDigestDate(start);
    start.setDate(start.getDate() - 6);
    const startDate = todayDigestDate(start);
    const signals = db.prepare(`
      SELECT ss.signal_type, ss.alpha_score, i.title, i.title_zh, i.canonical_url,
             i.published_at, s.label as source_label,
             a.one_liner_zh, a.short_summary_zh
      FROM signal_scores ss
      JOIN information_items i ON i.id = ss.item_id
      JOIN sources s ON i.source_id = s.id
      LEFT JOIN ai_summaries a ON a.rowid = (
        SELECT rowid FROM ai_summaries WHERE item_id = i.id
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      )
      WHERE ((i.digest_date BETWEEN ? AND ? AND length(i.digest_date) = 10)
          OR (i.digest_date BETWEEN ? AND ? AND length(i.digest_date) = 8))
        AND i.duplicate_of IS NULL AND ss.signal_type != 'uncategorized'
      ORDER BY ss.alpha_score DESC LIMIT 15
    `).all(startDate, endDate, compactDigestDate(startDate), compactDigestDate(endDate));

    let html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Eagleye Weekly Digest</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f5f5f5;margin:0;padding:20px}.container{max-width:600px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden}.header{background:#0e1c2c;color:#e5824e;padding:24px;text-align:center}.header h1{margin:0;font-size:24px}.header p{color:#999;margin:8px 0 0}.body{padding:24px}.item{border-bottom:1px solid #eee;padding:16px 0}.item:last-child{border-bottom:none}.item-title{font-size:15px;font-weight:600;color:#222;text-decoration:none}.item-meta{font-size:12px;color:#999;margin:4px 0}.item-summary{font-size:13px;color:#555;margin:8px 0;line-height:1.5}.badge{display:inline-block;padding:2px 8px;border-radius:3px;font-size:10px;font-weight:600;text-transform:uppercase;margin-right:4px}.footer{text-align:center;padding:20px;color:#999;font-size:11px}</style>
</head><body><div class="container">
<div class="header"><h1>🦅 Eagleye Weekly Digest</h1><p>Your top ${signals.length} signals this week</p></div>
<div class="body">`;
    for (const s of signals) {
      const typeColor = { origin_signal: '#e5824e', new_repo: '#4ec55e', new_paper: '#4e9de5', model_release: '#c54ee5', funding_signal: '#2ecc71', agent_signal: '#9b59b6' }[s.signal_type] || '#888';
      html += `<div class="item">
<a href="${escapeXML(/^https?:\/\//i.test(s.canonical_url) ? s.canonical_url : '#')}" class="item-title">${escapeXML(s.title_zh || s.title)}</a>
<div class="item-meta"><span class="badge" style="background:${typeColor};color:#fff">${escapeXML(s.signal_type).replace(/_/g, ' ')}</span> α${(s.alpha_score || 0).toFixed(2)} · ${escapeXML(s.source_label)} · ${escapeXML((s.published_at || '').slice(0, 10))}</div>`;
      if (s.short_summary_zh || s.one_liner_zh) {
        html += `<p class="item-summary">${escapeXML(s.short_summary_zh || s.one_liner_zh)}</p>`;
      }
      html += `</div>`;
    }
    html += `</div><div class="footer">Generated by Eagleye · ${new Date().toISOString().slice(0,10)}<br/><a href="http://localhost:${port}/for-you" style="color:#e5824e">View full radar →</a></div>
</div></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (err) {
    sendError(res, 500, `Email template error: ${err.message}`);
  }
}

// These handlers share the same authentication and plan policy as API feeds.
const feedHandlers = new Map([
  ['/feed.xml', mainFeed], ['/rss.xml', mainFeed], ['/feed.json', mainFeed],
  ['/rss-proxy', rssProxy], ['/opml.xml', opml], ['/email/digest', weeklyEmail],
]);

// Keep routing and the RSS reader's query-key policy on the same set of URLs.
// The browser's JSON source API retains the ordinary Reader policy.
function resolveFeed({ pathname, query }) {
  const handler = feedHandlers.get(pathname);
  if (handler) return { handler };
  const api = pathname.startsWith('/api/');
  const path = api ? pathname.slice(4) : pathname;
  if (path === '/watchlist/feed.xml' || /^\/(topics|entities)\/[^/]+\/feed\.xml$/.test(path)
      || (/^\/feed\/[^/]+$/.test(path) && (!api || ['atom', 'xml'].includes(query.format)))) {
    return { apiPath: '/api' + path };
  }
  return null;
}

module.exports = { resolveFeed };
