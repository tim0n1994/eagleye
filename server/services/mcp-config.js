/**
 * Eagleye — MCP Server Configuration
 *
 * Admin switch for the MCP data service. Stored in the user_data table under
 * the global scope (user_id ''), following the user-data getValue/setValue
 * pattern. The MCP process reads the same row with a read-only connection:
 *
 *   SELECT value FROM user_data WHERE key = 'mcp_server_config' AND user_id = ''
 *
 * Default on: a missing row reads back { enabled: true }. Fail-closed on
 * corruption: unparseable JSON or a non-boolean enabled field reads
 * { enabled: false }.
 */

const { setValue } = require('../db/user-data');
const { getDB } = require('../db/connection');
const { CONFIG_KEY, readMcpSwitch } = require('../db/mcp-switch');

function configDB() {
  const db = getDB();
  if (!db) throw new Error('MCP configuration database unavailable');
  return db;
}

function getMcpServerConfig() {
  return { enabled: readMcpSwitch(configDB()) };
}

function saveMcpServerConfig({ enabled } = {}) {
  if (typeof enabled !== 'boolean') {
    throw new Error('MCP server config requires a boolean "enabled" field');
  }
  configDB();
  setValue(CONFIG_KEY, { enabled });
  return { enabled };
}

module.exports = { getMcpServerConfig, saveMcpServerConfig, CONFIG_KEY };
