const { readBody, requireAdmin, sendJSON, sendError } = require('./_shared');
const { readAppearance, publishAppearance, AppearanceError } = require('../services/appearance');

module.exports = function register(routes) {
  routes['/api/admin/appearance/recommend'] = async (req, res) => {
    if (requireAdmin(req, res)) return;
    if (req.method !== 'POST') return sendError(res, 405, 'Method not allowed');
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      return sendError(res, 415, 'Use application/json');
    }
    try {
      const { recommendAppearance } = require('../services/appearance-recommendation');
      const config = await recommendAppearance();
      return sendJSON(res, 200, { status: 'ok', config });
    } catch {
      return sendError(res, 503, 'Appearance recommendation unavailable. Check the model configuration or retry.');
    }
  };

  routes['/api/appearance'] = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed');
    try {
      return sendJSON(res, 200, { status: 'ok', ...readAppearance() });
    } catch (error) {
      console.error('[appearance] Read failed:', error.message);
      return sendError(res, 503, 'Appearance settings unavailable');
    }
  };

  routes['/api/admin/appearance'] = async (req, res) => {
    if (requireAdmin(req, res)) return;
    if (req.method !== 'PUT') return sendError(res, 405, 'Method not allowed');
    let body;
    try {
      body = await readBody(req, 16384);
    } catch {
      return sendError(res, 400, 'Invalid appearance request');
    }
    try {
      return sendJSON(res, 200, { status: 'ok', ...publishAppearance(body) });
    } catch (error) {
      if (error instanceof AppearanceError) return sendError(res, error.status, error.message);
      console.error('[appearance] Publish failed:', error.message);
      return sendError(res, 503, 'Appearance settings could not be saved');
    }
  };
};
