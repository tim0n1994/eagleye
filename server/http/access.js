'use strict';

const auth = require('../services/auth');
const billing = require('../services/billing');
const { sendJSON, sendError } = require('../routes/_shared');

const PUBLIC_API = new Set([
  '/api/appearance', '/api/auth/forgot-password', '/api/auth/reset-password',
  '/api/auth/login', '/api/auth/register', '/api/auth/resend', '/api/auth/verify',
  '/api/auth/me', '/api/auth/logout', '/api/billing/plans', '/api/billing/webhook',
  '/api/publishing/social/x/return', '/api/publishing/social/buffer/return',
  '/api/publishing/social/bilibili/return', '/api/publishing/social/buffer/image',
]);

function allowedInPreview(pathname, method) {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method)
    || pathname.startsWith('/api/publishing/')
    || ['/api/auth/login', '/api/auth/logout', '/api/seen/batch'].includes(pathname)
    || /^\/api\/items\/[^/]+\/(seen|save)$/.test(pathname);
}

// Denials are written here. A successful request carries one resolved owner
// and the credential kind into both the entitlement check and the handler.
function authorize(req, res, { pathname, query }, { preview, feed }) {
  if (preview && pathname.startsWith('/api/') && !allowedInPreview(pathname, req.method)) {
    sendError(res, 409, '体验版开放阅读与个人创作；采集、系统配置、支付与账号变更请使用正式站点。');
    return false;
  }
  if (!feed && PUBLIC_API.has(pathname)) return true;

  let user = auth.getSessionUser(req);
  const viaKey = !user;
  if (!user) {
    const header = req.headers.authorization || '';
    const legacyKey = feed && !pathname.startsWith('/api/') ? header : '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : legacyKey;
    const key = bearer || (feed && !pathname.startsWith('/api/') && typeof query.key === 'string' ? query.key : '');
    if (key) user = auth.getApiKeyOwner(key);
  }
  if (!user) {
    sendError(res, 401, 'Authentication required');
    return false;
  }
  if (user.status !== 'active') {
    sendError(res, 403, 'Account disabled');
    return false;
  }
  if (!pathname.startsWith('/api/billing/')) {
    const denial = billing.gate(user, pathname, viaKey || feed);
    if (denial) {
      sendJSON(res, 402, denial);
      return false;
    }
  }
  if (pathname.startsWith('/api/admin/') && user.role !== 'admin') {
    sendError(res, 403, 'Admin access required');
    return false;
  }
  req.user = user;
  req.authViaApiKey = viaKey;
  return true;
}

module.exports = { authorize };
