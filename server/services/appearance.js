const { getDB } = require('../db/connection');
const { STYLE_IDS, MODULES, DEFAULT_CONFIG } = require('../../js/modules/appearance-catalog.js');

class AppearanceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateConfig(value) {
  if (!record(value) || Object.keys(value).some(key => !['version', 'site', 'overrides'].includes(key))
      || value.version !== 1 || !STYLE_IDS.includes(value.site) || !record(value.overrides)) {
    throw new AppearanceError(400, 'Invalid appearance configuration');
  }
  for (const [key, style] of Object.entries(value.overrides)) {
    if (!Object.hasOwn(MODULES, key) || !MODULES[key].allow.includes(style)) {
      throw new AppearanceError(400, 'Unknown module or unsupported style');
    }
  }
  return value;
}

function readAppearance(db = getDB()) {
  const row = db.prepare('SELECT config_json, revision FROM site_appearance WHERE id = 1').get();
  if (!row) throw new Error('Appearance configuration missing');
  const stored = JSON.parse(row.config_json);
  if (!record(stored) || stored.version !== 1 || !record(stored.overrides)) {
    throw new Error('Unsupported appearance configuration');
  }
  // Drop retired presets/overrides on read so a later catalog revision can be deployed safely.
  const overrides = Object.fromEntries(Object.entries(stored.overrides).filter(
    ([key, style]) => Object.hasOwn(MODULES, key) && MODULES[key].allow.includes(style)
  ));
  return {
    config: {version: 1, site: STYLE_IDS.includes(stored.site) ? stored.site : DEFAULT_CONFIG.site, overrides},
    revision: row.revision,
  };
}

function publishAppearance(body, db = getDB()) {
  if (!record(body) || Object.keys(body).some(key => !['config', 'revision'].includes(key))
      || !Number.isSafeInteger(body.revision) || body.revision < 0) {
    throw new AppearanceError(400, 'Provide a configuration and its current revision');
  }
  const config = validateConfig(body.config);
  const updated = db.prepare(
    'UPDATE site_appearance SET config_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?'
  ).run(JSON.stringify(config), body.revision);
  if (!updated.changes) throw new AppearanceError(409, 'Appearance changed. Reload settings before publishing.');
  return { config, revision: body.revision + 1 };
}

module.exports = { readAppearance, publishAppearance, AppearanceError };
