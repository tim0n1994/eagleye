const { readBody, requireAdmin, sendJSON, sendError } = require('./_shared');

/**
 * @param {Record<string, Function>} routes
 * @returns {void}
 */
function register(routes) {
  const { getMcpServerConfig, saveMcpServerConfig } = require('../services/mcp-config');

  routes['/api/settings/mcp'] = async (req, res) => {
    if (requireAdmin(req, res)) return;
    if (!['GET', 'PUT'].includes(req.method)) return sendError(res, 405, 'Method not allowed');
    let body;
    if (req.method === 'PUT') {
      try { body = await readBody(req, 2048); } catch { return sendError(res, 400, 'Invalid JSON'); }
      if (typeof body?.enabled !== 'boolean') {
        return sendError(res, 400, 'A boolean "enabled" field is required');
      }
    }
    try {
      const config = body ? saveMcpServerConfig(body) : getMcpServerConfig();
      return sendJSON(res, 200, { status: 'ok', config });
    } catch (error) {
      console.warn('[mcp] Configuration unavailable:', error.message);
      return sendError(res, 503, 'MCP configuration unavailable');
    }
  };
}

module.exports = register;
