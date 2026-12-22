'use strict';

const url = require('node:url');
const { getDB } = require('../db/connection');
const { isPublishingPreview } = require('../config');
const { registerRoutes, sendError } = require('../routes/api');
const { authorize } = require('./access');
const { createRouter } = require('./router');
const { resolveFeed } = require('./feeds');
const { servePage } = require('./static');
const bloomtaxon = require('../routes/bloomtaxon');

function createRequestHandler(port) {
  const routes = Object.create(null);
  registerRoutes(routes);
  const resolveRoute = createRouter(routes);
  const preview = isPublishingPreview();

  return async function handleRequest(req, res) {
    try {
      const parsed = url.parse(req.url, true);
      const { pathname } = parsed;
      const logPath = pathname.replace(/(\/api\/auth\/keys\/).+$/, '$1[REDACTED]');
      console.log(`[${new Date().toISOString()}] ${req.method} ${logPath}`);

      if (bloomtaxon.routes.has(pathname)) {
        try {
          return await bloomtaxon.handleBloomTaxon(req, res, parsed, { preview });
        } catch {
          return bloomtaxon.sendUnavailable(req, res);
        }
      }
      if (pathname === '/bloomtaxon' || pathname === '/bloomtaxon/') {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Vary', 'Cookie');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
        const user = require('../services/auth').getSessionUser(req);
        if (!bloomtaxon.isBloomTaxonMember(user)) return sendError(res, 404, 'Not Found');
        if (pathname.endsWith('/')) {
          res.writeHead(308, { Location: '/bloomtaxon' });
          return res.end();
        }
        if (!['GET', 'HEAD'].includes(req.method)) return sendError(res, 405, 'Method not allowed');
      }

      const api = pathname.startsWith('/api/');
      const feed = resolveFeed(parsed);
      // Public subscription links require Analyst. The source API also
      // offers its Atom representation to signed-in Readers on the API URL.
      const subscription = Boolean(feed?.handler || pathname.startsWith('/feed/') || pathname.endsWith('/feed.xml'));
      if (api || subscription) {
        if (!authorize(req, res, parsed, { preview, feed: subscription })) return;
      }
      if (!api && !feed) return await servePage(req, res, pathname, port);
      if (feed?.handler) return await feed.handler(req, res, parsed, port);

      if (api && Math.random() < 0.01) {
        try { getDB().prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run(); } catch {}
      }

      let match;
      try {
        match = resolveRoute(feed?.apiPath || pathname);
      } catch (error) {
        if (error instanceof URIError) return sendError(res, 400, 'Invalid URL encoding');
        throw error;
      }
      if (!match) return sendError(res, 404, 'API endpoint not found');
      await match.handler(req, res, parsed, match.params);
    } catch (error) {
      console.error('SERVER ERROR:', error);
      if (!res.headersSent) sendError(res, 500, 'Server Error');
      else if (!res.writableEnded) res.destroy();
    }
  };
}

module.exports = { createRequestHandler };
