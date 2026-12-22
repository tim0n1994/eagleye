const CONFIG_KEY = 'mcp_server_config';

// Each process supplies its own connection. Only an absent row defaults to on.
function readMcpSwitch(db) {
  const row = db.prepare("SELECT value FROM user_data WHERE key = ? AND user_id = ''").get(CONFIG_KEY);
  if (!row) return true;
  try {
    return JSON.parse(row.value)?.enabled === true;
  } catch {
    return false;
  }
}

module.exports = { CONFIG_KEY, readMcpSwitch };
