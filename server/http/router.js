'use strict';

// These legacy detail URLs also accepted unescaped slashes in the last value.
// Keep that compatibility only for the existing keys, after subroutes match.
const REMAINDER_ROUTES = new Set([
  '/api/topics/:slug', '/api/items/:id', '/api/feed/:source', '/api/source/:slug',
  '/api/tags/:slug', '/api/jobs/:id', '/api/entities/:slug', '/api/auth/keys/:key',
]);

function literal(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(key, handler) {
  const segments = key.split('/');
  const pattern = segments.map(segment => {
    const match = /^:(\w+)(.*)$/.exec(segment);
    if (!match) return literal(segment);
    const [, name, suffix] = match;
    let value = '[^/]+';
    if (REMAINDER_ROUTES.has(key)) value = '.+';
    if (name === 'year') value = '[0-9]{4}';
    if (name === 'index' && suffix === '.png') value = '[0-9]+';
    return '(?<' + name + '>' + value + ')' + literal(suffix);
  }).join('/');
  return { key, handler, depth: segments.length, pattern: new RegExp('^' + pattern + '$') };
}

// Compile once from the domain registrations. No second table of endpoint
// names is needed to dispatch parameterized routes.
function createRouter(routes) {
  const exact = new Map();
  const dynamic = [];
  for (const [key, handler] of Object.entries(routes)) {
    if (key.includes('/:')) dynamic.push(compile(key, handler));
    else exact.set(key, handler);
  }
  dynamic.sort((a, b) => b.depth - a.depth);
  return function resolveRoute(pathname) {
    const fixed = exact.get(pathname);
    if (fixed) return { key: pathname, handler: fixed };
    for (const { key, handler, pattern } of dynamic) {
      const match = pattern.exec(pathname);
      if (!match) continue;
      const params = {};
      for (const [name, value] of Object.entries(match.groups)) params[name] = decodeURIComponent(value);
      return { key, handler, params };
    }
    return null;
  };
}

module.exports = { createRouter };
