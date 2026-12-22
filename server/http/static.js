'use strict';

const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const zlib = require('node:zlib');
const { getDB } = require('../db/connection');
const { sendError } = require('../routes/_shared');
const { isPublishingPreview } = require('../config');
const { frontendAssetVersion, versionAssetReferences, publicAssetPath } = require('../services/frontend-assets');
const { readAppearance } = require('../services/appearance');
const { appearanceModule, resolveStyle, DEFAULT_CONFIG } = require('../../js/modules/appearance-catalog.js');

const ROOT = path.resolve(__dirname, '../..');
const FRONTEND_ASSET_VERSION = frontendAssetVersion(ROOT);
const PUBLISHING_PREVIEW = isPublishingPreview();

// --- MIME Types ---
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
};

function mimeType(ext) {
  return MIME[ext] || 'application/octet-stream';
}

// --- Static File Serving ---
// The repo root holds eagleye.db (password hashes, session tokens, API keys),
// .env, server-side source and *.log. Serving ROOT wholesale made all of it
// downloadable without auth, so static serving is restricted to the asset
// surface index.html actually references. Add a path here to make it public.
const PUBLIC_DIRS = ['/css/', '/js/', '/icons/'];
const PUBLIC_FILES = new Set(['/index.html', '/privacy.html', '/browser-publishing.html', '/manifest.json', '/sw.js', '/favicon.ico']);

function isPublicAsset(p) {
  return PUBLIC_FILES.has(p) || PUBLIC_DIRS.some((dir) => p.startsWith(dir));
}

// Text assets are worth compressing; the image formats already are.
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.json', '.svg', '.xml']);

// Compressing ~3MB of assets on every request would cost more than it saves, so
// each (file, mtime, encoding) is compressed once and kept. Entries are keyed by
// mtime, so editing a file supersedes its entry rather than serving stale bytes.
const _assetCache = new Map();
const MAX_CACHED_ASSETS = 200;

function negotiateEncoding(accept) {
  const a = String(accept || '');
  if (/(^|,)\s*br\b/.test(a)) return 'br';
  if (/(^|,)\s*gzip\b/.test(a)) return 'gzip';
  return null;
}

function compressAsset(buf, encoding, cb) {
  if (encoding === 'br') {
    // Quality 5 rather than the default 11: ~10x faster to compress for a few
    // percent more bytes, and this runs on the request path the first time.
    zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, cb);
  } else {
    zlib.gzip(buf, { level: 6 }, cb);
  }
}

/**
 * Cache policy by path. HTML points at a content-versioned asset tree, so
 * relative module imports keep the version across the whole graph. Retain
 * no-cache for unversioned and older clients; vendored libraries and icons
 * change rarely and get a bounded max-age instead of a year-long pin.
 */
function cacheControlFor(safePath) {
  if (safePath.startsWith('/js/lib/') || safePath.startsWith('/icons/')) {
    return 'public, max-age=604800';
  }
  return 'no-cache';
}

function serveStatic(res, reqPath, req) {
  const safePath = publicAssetPath(path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/g, ''));
  const filePath = path.join(ROOT, safePath);

  if (!filePath.startsWith(ROOT)) {
    return sendError(res, 403, 'Forbidden');
  }

  // 404 rather than 403 so a probe can't distinguish "exists but private".
  if (!isPublicAsset(safePath)) {
    return sendError(res, 404, 'Not Found');
  }

  fs.stat(filePath, (statErr, st) => {
    if (statErr || !st.isFile()) {
      return sendError(res, statErr && statErr.code !== 'ENOENT' ? 500 : 404,
        statErr && statErr.code !== 'ENOENT' ? 'Server Error' : 'Not Found');
    }

    const ext = path.extname(filePath).toLowerCase();
    // Include the published appearance and module in both cache keys. Detail
    // URLs in a module share the same shell; never cache per query or user.
    let appearance, moduleId, versionSuffix = '';
    if (ext === '.html') {
      moduleId = appearanceModule(url.parse(req.url).pathname);
      try {
        appearance = readAppearance();
      } catch (error) {
        console.error('[appearance] Using default for page render:', error.message);
        appearance = {config: DEFAULT_CONFIG, revision: -1};
      }
      versionSuffix = `-${FRONTEND_ASSET_VERSION}${PUBLISHING_PREVIEW ? '-preview' : ''}-${moduleId}-${appearance.revision}`;
    }
    const etag = `"${st.size.toString(16)}-${st.mtimeMs.toString(16)}${versionSuffix}"`;
    const base = {
      'Content-Type': mimeType(ext),
      'Cache-Control': res.getHeader('Cache-Control') || cacheControlFor(safePath),
      ETag: etag,
    };
    // Preserve page-specific cache restrictions on both 200 and 304.
    if (COMPRESSIBLE.has(ext)) {
      const vary = res.getHeader('Vary');
      base.Vary = vary ? vary + ', Accept-Encoding' : 'Accept-Encoding';
    }

    // Unchanged since the client last fetched it: skip the body entirely.
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, base);
      return res.end();
    }

    const encoding = COMPRESSIBLE.has(ext) ? negotiateEncoding(req && req.headers['accept-encoding']) : null;

    const key = `${filePath}|${etag}|${encoding || 'raw'}`;
    const hit = _assetCache.get(key);
    if (hit) {
      if (encoding) base['Content-Encoding'] = encoding;
      res.writeHead(200, base);
      return res.end(hit);
    }

    fs.readFile(filePath, (err, data) => {
      if (err) return sendError(res, err.code === 'ENOENT' ? 404 : 500, err.code === 'ENOENT' ? 'Not Found' : 'Server Error');

      if (appearance) {
        const style = resolveStyle(appearance.config, moduleId);
        const state = JSON.stringify(appearance).replace(/</g, '\\u003c');
        let html = data.toString('utf8')
          .replace('<html ', `<html data-design-module="${moduleId}" data-design-style="${style}" `)
          .replace('<!-- Published appearance -->', `<script type="application/json" id="siteAppearance">${state}</script>`);
        if (PUBLISHING_PREVIEW) html = html.replace('<!-- Runtime preview notice -->', '<div class="publishing-preview-notice" role="status">个人创作体验版 · 使用真实数据副本，批注与草稿保存在本体验版。请使用原有账号登录。</div>');
        data = Buffer.from(versionAssetReferences(html, FRONTEND_ASSET_VERSION));
      }

      const store = (body) => {
        if (_assetCache.size >= MAX_CACHED_ASSETS) _assetCache.clear();
        _assetCache.set(key, body);
      };

      if (!encoding) {
        store(data);
        res.writeHead(200, base);
        return res.end(data);
      }

      compressAsset(data, encoding, (zErr, out) => {
        // Compression is an optimisation; if it fails, serve the original.
        if (zErr) {
          res.writeHead(200, base);
          return res.end(data);
        }
        store(out);
        base['Content-Encoding'] = encoding;
        res.writeHead(200, base);
        res.end(out);
      });
    });
  });
}

async function servePage(req, res, pathname, port) {
  // --- robots.txt ---
  if (pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`User-agent: *\nAllow: /\nSitemap: http://localhost:${port}/sitemap.xml\n`);
    return;
  }

  // --- Sitemap.xml: list stable URLs for SEO (§3: every page has a shareable URL) ---
  if (pathname === '/sitemap.xml') {
    try {
      const db = getDB();
      const base = `http://localhost:${port}`;
      let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
      // Static pages
      const staticPages = ['/', '/for-you', '/papers', '/signals', '/digest', '/sources', '/discover', '/physical-ai', '/trends', '/system-status', '/year', '/compare', '/search', '/help', '/saved', '/watchlist', '/stories', '/topics', '/tags'];
      for (const p of staticPages) xml += `  <url><loc>${base}${p}</loc></url>\n`;
      // Sources
      const sources = db.prepare('SELECT slug FROM sources WHERE is_active = 1').all();
      for (const s of sources) xml += `  <url><loc>${base}/sources/${s.slug}</loc></url>\n`;
      // Topics
      const topics = db.prepare('SELECT slug FROM topics').all();
      for (const t of topics) xml += `  <url><loc>${base}/topics/${t.slug}</loc></url>\n`;
      // Recent digest dates (last 30)
      const dates = db.prepare('SELECT DISTINCT digest_date FROM information_items ORDER BY digest_date DESC LIMIT 30').all();
      for (const d of dates) xml += `  <url><loc>${base}/digest/${d.digest_date}</loc></url>\n`;
      // Years
      const years = db.prepare('SELECT DISTINCT substr(digest_date,1,4) AS y FROM information_items').all();
      for (const y of years) xml += `  <url><loc>${base}/year/${y.y}</loc></url>\n`;
      xml += '</urlset>';
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(xml);
    } catch (err) {
      sendError(res, 500, `Sitemap error: ${err.message}`);
    }
    return;
  }

  // Dotfiles are not application routes. Do not return a successful SPA
  // document for private-file probes such as /.env or /.git/config.
  if (pathname.split('/').some(segment => segment.startsWith('.'))) {
    return sendError(res, 404, 'Not Found');
  }

  if (pathname === '/browser-publishing.zip' && ['GET', 'HEAD'].includes(req.method)) {
    const bundle = await require('../services/browser-publishing').extensionZip();
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="Eagleye-Browser-Publishing.zip"',
      'Content-Length': bundle.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : bundle);
  }

  // --- Serve HTML pages for SPA routing ---
  if (pathname === '/privacy' || pathname === '/privacy-policy') {
    serveStatic(res, '/privacy.html', req);
  } else if (pathname === '/' || !path.extname(pathname)) {
    serveStatic(res, '/index.html', req);
  } else {
    serveStatic(res, pathname, req);
  }
}

module.exports = { servePage };
